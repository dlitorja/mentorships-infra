import { inngest } from "../../client";
import { Id } from "@/convex/_generated/dataModel";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportInfo } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { sendRefundNotification } from "@/lib/emails/refund-notification";

/**
 * Processes a Stripe refund for a mentorship purchase.
 *
 * Triggered by: `stripe/charge.refunded` (and re-emitted by
 * `charge.refund.updated` when a refund's status changes).
 *
 * The event carries Stripe's **cumulative** `amount_refunded` for the charge,
 * not the delta for this event. This function diffs it against the amount
 * already recorded on the payment, so:
 *
 * - a $1 partial refund records $1 and leaves the pack, inventory, and seat
 *   untouched;
 * - a second refund that brings the total to the original amount records the
 *   remainder, then flips the pack/order/payment to refunded, restores one
 *   inventory unit, and releases the seat;
 * - a replay with no new amount is a no-op.
 *
 * The previous implementation ignored `amount_refunded` entirely and treated
 * every `charge.refunded` (including a partial) as a full refund.
 *
 * @returns Object with the recorded refund amount and whether it completed the refund.
 */
export const processStripeRefund = inngest.createFunction(
  {
    id: "process-stripe-refund",
    name: "Process Stripe Refund",
    retries: 3,
    triggers: [{ event: "stripe/charge.refunded" }],
    // The refund worker exhausted its retries. Money may already be refunded
    // at the provider; this alert exists so a human runs the close-out/receipt.
    onFailure: async ({ error, event }: { error: unknown; event: { data?: unknown } }) => {
      await sendOpsAlert({
        severity: "critical",
        event: "refund.failed",
        message: "Refund worker exhausted its retries; verify the refund and close-out",
        source: "inngest:process-stripe-refund",
        entityId: String((event.data as any)?.paymentIntentId ?? "unknown"),
        context: {
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      });
    },
  },
  async ({ event, step }) => {
    const { paymentIntentId, amountRefunded, chargeId, refundId, refundAmount } =
      event.data as {
        paymentIntentId: string;
        amountRefunded?: number;
        chargeAmount?: number;
        chargeId?: string;
        /** The specific Stripe refund this event is about, when known. */
        refundId?: string;
        /** This refund's own amount, when known (used by the zero-delta echo). */
        refundAmount?: string;
      };

    const payment = await step.run("get-payment", async () => {
      return await convexServerCall<any>("/payments/get-by-provider-id", {
        provider: "stripe",
        providerPaymentId: paymentIntentId,
      });
    });

    if (!payment) {
      throw new Error(`Payment not found for payment intent: ${paymentIntentId}`);
    }

    const originalAmount = Number(payment.amount);
    const priorRefunded = Number(payment.refundedAmount || "0");

    // Stripe reports cents. Fall back to "full refund" only when the event
    // carries no amount (older test payloads), which matches the pre-fix
    // behaviour rather than silently recording zero.
    const cumulativeRefunded =
      typeof amountRefunded === "number" && amountRefunded >= 0
        ? amountRefunded / 100
        : originalAmount;

    // Concurrency-safe: send the CUMULATIVE total and let the mutation compute
    // the delta. Two deliveries of the same event then produce one write and
    // one zero-delta no-op instead of adding the same refund twice.
    const recorded = await step.run("record-refund", async () => {
      return await convexServerCall<any>("/payments/apply-refund", {
        paymentId: payment._id as Id<"payments">,
        refundedTotal: cumulativeRefunded.toFixed(2),
      });
    });

    if (!recorded?.payment) {
      throw new Error("Failed to record refund on payment");
    }

    const updatedPayment = recorded.payment;
    const appliedDelta = Number(recorded.applied ?? 0);

    // Receipts are keyed on the specific provider refund, never on the
    // payment's cumulative refunded amount: an older echo must not take a
    // newer refund's key (the exact bug this replaces).
    const receiptRefundId = refundId ?? cumulativeRefunded.toFixed(2);
    const receiptKey = `refund-email:${payment._id}:${receiptRefundId}`;

    if (!Number.isFinite(appliedDelta) || appliedDelta <= 0) {
      // A provider echo (the webhook for an admin-issued refund) has no new
      // amount to record. The admin receipt send may have failed, though, and
      // Stripe's echo is the only rescue — resend with the SAME per-refund key
      // so Resend dedupes a successful earlier send and delivers a missing one.
      if (refundAmount) {
        const sessionPackForReceipt = await step.run(
          "get-session-pack-for-echo",
          async () => {
            return await convexServerCall<any>("/session-packs/get-by-payment-id", {
              paymentId: payment._id,
            });
          }
        );

        await step.run("resend-refund-email", async () => {
          return await sendRefundNotification({
            source: "inngest:process-stripe-refund",
            provider: "stripe",
            // `updatedPayment` is the state that produced this zero-delta
            // result. Using the pre-record snapshot could describe a refund as
            // partial and "still refundable" after another delivery had
            // already recorded the full amount.
            payment: updatedPayment,
            sessionPack: sessionPackForReceipt,
            refundAmount,
            refundType: updatedPayment.status === "refunded" ? "full" : "partial",
            originalAmount: updatedPayment.amount,
            refundedTotal: updatedPayment.refundedAmount ?? null,
            remainingRefundable: (
              Number(updatedPayment.amount) -
              Number(updatedPayment.refundedAmount ?? 0)
            ).toFixed(2),
            customReason: "Refunded by Stripe",
            providerReference: refundId ?? chargeId ?? null,
            refundId: receiptRefundId,
            idempotencyKey: receiptKey,
          });
        });
      }

      await reportInfo({
        source: "inngest:process-stripe-refund",
        message: "Refund already recorded; receipt reconciled",
        level: "info",
        context: {
          paymentIntentId,
          paymentId: payment._id,
          cumulativeRefunded,
          priorRefunded,
          refundId: refundId ?? null,
          attemptedReceiptResend: Boolean(refundAmount),
        },
      });
      return {
        success: true,
        alreadyRecorded: true,
        paymentId: payment._id,
        refundedAmount: priorRefunded.toFixed(2),
      };
    }

    await step.run("sync-payment-updated", async () => {
      await inngest.send({
        name: "data.sync/payment.updated",
        data: {
          id: updatedPayment._id,
          orderId: updatedPayment.orderId,
          status: updatedPayment.status,
          refundedAmount: updatedPayment.refundedAmount ?? null,
          updatedAt: Date.now(),
        },
      });
    });

    const sessionPack = await step.run("get-session-pack", async () => {
      return await convexServerCall<any>("/session-packs/get-by-payment-id", {
        paymentId: payment._id,
      });
    });

    const fullyRefunded = updatedPayment.status === "refunded";

    const receiptFields = {
      originalAmount: payment.amount,
      refundedTotal: updatedPayment.refundedAmount ?? payment.refundedAmount ?? null,
      remainingRefundable: (
        Number(payment.amount) - Number(updatedPayment.refundedAmount ?? 0)
      ).toFixed(2),
      providerReference: chargeId ?? null,
      // The provider refund id (not the charge id) is the alert identity.
      // Older events carry no refund id; `receiptRefundId` is the same
      // cumulative-total fallback used by the receipt idempotency key, so a
      // resend can reconstruct the same identity.
      refundId: receiptRefundId,
    };

    if (!fullyRefunded) {
      await step.run("send-refund-email", async () => {
        return await sendRefundNotification({
          source: "inngest:process-stripe-refund",
          provider: "stripe",
          payment: updatedPayment,
          sessionPack,
          // The provider's amount for THIS refund, not the cumulative delta:
          // out-of-order deliveries can make `appliedDelta` cover several
          // refunds, which overstated the receipt. Fall back to the delta only
          // for older events that carry no amount.
          refundAmount: refundAmount ?? appliedDelta.toFixed(2),
          refundType: "partial",
          ...receiptFields,
          packClosed: false,
          workspaceEnded: false,
          customReason: "Refunded by Stripe",
          idempotencyKey: receiptKey,
        });
      });

      await step.run("sync-order-updated", async () => {
        await inngest.send({
          name: "data.sync/order.updated",
          data: {
            id: updatedPayment.orderId,
            status: "paid",
            updatedAt: Date.now(),
          },
        });
      });

      await reportInfo({
        source: "inngest:process-stripe-refund",
        message: "Partial refund recorded; pack, inventory, and seat unchanged",
        level: "info",
        context: {
          paymentIntentId,
          paymentId: updatedPayment._id,
          appliedDelta,
          refundedAmount: updatedPayment.refundedAmount,
          originalAmount,
        },
      });

      return {
        success: true,
        fullyRefunded: false,
        paymentId: updatedPayment._id,
        refundedAmount: updatedPayment.refundedAmount,
      };
    }

    // Fully refunded: one shared close-out decides whether the pack closes,
    // keeps carried credits, or removes rolled-over credits. It also owns the
    // seat release and inventory restore, so the admin and webhook paths
    // cannot each add a seat for the same refund.
    let packClosed: boolean | null = null;
    let workspaceEnded: boolean | null = null;
    if (sessionPack) {
      const closeOut = await step.run("close-out-refund", async () => {
        return await convexServerCall<any>("/session-packs/refund-closeout", {
          sessionPackId: sessionPack._id,
        });
      });
      packClosed = Boolean(closeOut?.closed);
      workspaceEnded = closeOut?.alreadyClosed
        ? null
        : closeOut?.closed
          ? Boolean(closeOut.seatReleased)
          : false;

      await step.run("sync-session-pack-updated", async () => {
        await inngest.send({
          name: "data.sync/sessionPack.updated",
          data: {
            id: sessionPack._id,
            status: closeOut?.closed ? "refunded" : "active",
            updatedAt: Date.now(),
          },
        });
      });
    }

    await step.run("send-refund-email", async () => {
      return await sendRefundNotification({
        source: "inngest:process-stripe-refund",
        provider: "stripe",
        payment: updatedPayment,
        sessionPack,
        refundAmount: refundAmount ?? appliedDelta.toFixed(2),
        refundType: "full",
        ...receiptFields,
        packClosed,
        workspaceEnded,
        customReason: "Refunded by Stripe",
        idempotencyKey: receiptKey,
      });
    });

    await step.run("sync-order-updated", async () => {
      await inngest.send({
        name: "data.sync/order.updated",
        data: {
          id: updatedPayment.orderId,
          status: "refunded",
          updatedAt: Date.now(),
        },
      });
    });

    return {
      success: true,
      fullyRefunded: true,
      paymentId: updatedPayment._id,
      sessionPackId: sessionPack?._id ?? null,
      refundedAmount: updatedPayment.refundedAmount,
    };
  }
);
