import { inngest } from "../../client";
import { Id } from "@/convex/_generated/dataModel";
import { getPayPalRefund } from "@mentorships/payments";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportError, reportInfo } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { sendRefundNotification } from "@/lib/emails/refund-notification";

/**
 * Processes a PayPal refund for a mentorship purchase.
 *
 * Triggered by: `paypal/payment.capture.refunded`
 *
 * The event carries the refund's own amount when PayPal includes it on the
 * resource. This function records the refund cumulatively, so:
 *
 * - a partial refund records its amount and leaves the pack, inventory, and
 *   seat untouched;
 * - a refund that brings the total to the original amount runs the same
 *   `refund-closeout` as the admin route and the Stripe worker — pack closed,
 *   one inventory unit restored, seat released, workspace ended;
 * - a replay with no new amount is a no-op.
 *
 * It previously marked the pack refunded and incremented inventory directly,
 * skipped the seat/workspace close-out, assumed every refund was a full refund,
 * and never emailed the student.
 *
 * @returns Object with success status, sessionPackId, and paymentId
 */
export const processPayPalRefund = inngest.createFunction(
  {
    id: "process-paypal-refund",
    name: "Process PayPal Refund",
    retries: 3,
    triggers: [{ event: "paypal/payment.capture.refunded" }],
    // The refund worker exhausted its retries. Money may already be refunded
    // at the provider; this alert exists so a human runs the close-out/receipt.
    onFailure: async ({ error, event }: { error: unknown; event: { data?: unknown } }) => {
      await sendOpsAlert({
        severity: "critical",
        event: "refund.failed",
        message: "Refund worker exhausted its retries; verify the refund and close-out",
        source: "inngest:process-paypal-refund",
        entityId: String((event.data as any)?.captureId ?? "unknown"),
        context: {
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      });
    },
  },
  async ({ event, step }) => {
    const { captureId, refundId, refundAmount } = event.data as {
      captureId: string;
      refundId?: string;
      refundAmount?: string;
    };

    const payment = await step.run("get-payment", async () => {
      return await convexServerCall<any>("/payments/get-by-provider-id", {
        provider: "paypal",
        providerPaymentId: captureId,
      });
    });

    if (!payment) {
      throw new Error(`Payment not found for capture: ${captureId}`);
    }

    if (payment.status === "refunded") {
      // A full refund was already recorded (admin route, or an earlier
      // delivery). Money/close-out work is done, but the receipt may have
      // failed — the admin route only sends after the provider refund commits.
      // Reuse the same refundId-keyed idempotency key so a successful earlier
      // send makes this a no-op, while a failed one is retried here.
      const sessionPackForReceipt = await step.run(
        "get-session-pack",
        async () => {
          return await convexServerCall<any>("/session-packs/get-by-payment-id", {
            paymentId: payment._id,
          });
        }
      );

      // The event's own amount is authoritative. Never fall back to the
      // payment's cumulative `refundedAmount`: after a $20 and an $80 refund, a
      // delayed event for the $20 would otherwise send a $100 receipt. Read the
      // refund from PayPal when the event omits the amount.
      const receiptAmount = await step.run("resolve-refund-amount", async () => {
        if (typeof refundAmount === "string" && refundAmount.length > 0) {
          return refundAmount;
        }
        if (typeof refundId !== "string" || refundId.length === 0) return null;
        try {
          const refund = await getPayPalRefund(refundId);
          return refund.amount?.value ?? null;
        } catch (error) {
          await reportError({
            source: "inngest:process-paypal-refund",
            error,
            message: "Could not read the refund amount from PayPal",
            level: "warn",
            context: { captureId, refundId, paymentId: payment._id },
          });
          return null;
        }
      });

      if (!receiptAmount) {
        await reportInfo({
          source: "inngest:process-paypal-refund",
          message: "Refund already recorded, but its amount is unknown; receipt skipped",
          level: "warn",
          context: { captureId, refundId, paymentId: payment._id },
        });
      } else {
        await step.run("send-refund-email", async () => {
          return await sendRefundNotification({
            source: "inngest:process-paypal-refund",
            provider: "paypal",
            payment,
            sessionPack: sessionPackForReceipt,
            refundAmount: receiptAmount,
            refundType: "full",
            originalAmount: payment.amount,
            refundedTotal: payment.refundedAmount ?? payment.amount,
            remainingRefundable: "0.00",
            packClosed: sessionPackForReceipt?.status === "refunded",
            workspaceEnded: sessionPackForReceipt?.status === "refunded",
            customReason: "Refunded by PayPal",
            providerReference: refundId ?? captureId,
            refundId: refundId ?? null,
            idempotencyKey: refundId
              ? `refund-email:${payment._id}:${refundId}`
              : undefined,
          });
        });
      }

      return {
        message: "Payment already refunded",
        paymentId: payment._id,
        alreadyProcessed: true,
      };
    }

    const priorRefunded = Number(payment.refundedAmount || "0");

    // Never guess a refund amount. Every real PayPal refund event carries the
    // refund resource's id and amount; an event without an id (the test bypass,
    // or a malformed delivery) is left for a human instead of being recorded as
    // a full refund — that guess is exactly what turned a recorded $50 partial
    // into a $100 full refund and closed the pack.
    if (typeof refundId !== "string" || refundId.length === 0) {
      await reportInfo({
        source: "inngest:process-paypal-refund",
        message: "Refund event has no refund id; not recording money",
        level: "warn",
        context: { captureId, paymentId: payment._id },
      });
      return {
        success: false,
        skipped: "missing_refund_id" as const,
        paymentId: payment._id,
        refundedAmount: priorRefunded.toFixed(2),
      };
    }

    // Current producers include the refund amount. Older ones (apps/web, the
    // edge worker, queued events) send only the id, so read the authoritative
    // amount from PayPal instead of assuming the whole capture was returned.
    const delta = await step.run("resolve-refund-amount", async () => {
      if (typeof refundAmount === "string" && refundAmount.length > 0) {
        return Number(refundAmount);
      }
      try {
        const refund = await getPayPalRefund(refundId);
        return Number(refund.amount?.value ?? Number.NaN);
      } catch (error) {
        await reportError({
          source: "inngest:process-paypal-refund",
          error,
          message: "Could not read the refund amount from PayPal",
          level: "warn",
          context: { captureId, refundId, paymentId: payment._id },
        });
        return Number.NaN;
      }
    });

    if (!Number.isFinite(delta) || delta <= 0) {
      await reportInfo({
        source: "inngest:process-paypal-refund",
        message: "Refund event has no usable amount; not recording money",
        level: "warn",
        context: { captureId, refundId, paymentId: payment._id },
      });
      return {
        success: false,
        skipped: "missing_refund_amount" as const,
        paymentId: payment._id,
        refundedAmount: priorRefunded.toFixed(2),
      };
    }

    const recorded = await step.run("record-refund", async () => {
      // Keyed by the provider's refund id: PayPal echoes refunds the admin
      // route just recorded, and counting the same id twice would turn a $50
      // partial into a full refund.
      return await convexServerCall<any>("/payments/apply-refund", {
        paymentId: payment._id as Id<"payments">,
        refundId,
        refundAmount: delta.toFixed(2),
        source: "paypal:webhook",
      });
    });

    if (!recorded?.payment) {
      throw new Error("Failed to record refund on payment");
    }

    const updatedPayment = recorded.payment;
    const appliedDelta = Number(recorded.applied ?? 0);

    const sessionPack = await step.run("get-session-pack", async () => {
      return await convexServerCall<any>("/session-packs/get-by-payment-id", {
        paymentId: payment._id,
      });
    });

    const receiptFields = {
      originalAmount: payment.amount,
      refundedTotal: updatedPayment.refundedAmount ?? payment.refundedAmount ?? null,
      remainingRefundable: (
        Number(payment.amount) - Number(updatedPayment.refundedAmount ?? 0)
      ).toFixed(2),
      providerReference: refundId ?? captureId,
      refundId: refundId ?? null,
      idempotencyKey: refundId
        ? `refund-email:${payment._id}:${refundId}`
        : undefined,
    };

    if (!Number.isFinite(appliedDelta) || appliedDelta <= 0) {
      // PayPal echoes a refund the admin route created; if that send was
      // skipped, the echo is the only chance to email the student. The key
      // makes a duplicate a no-op.
      const fullyRefunded = updatedPayment.status === "refunded";
      await step.run("send-refund-email", async () => {
        return await sendRefundNotification({
          source: "inngest:process-paypal-refund",
          provider: "paypal",
          payment: updatedPayment,
          sessionPack,
          refundAmount: delta.toFixed(2),
          // A replayed partial refund must not be described as full.
          refundType: fullyRefunded ? "full" : "partial",
          ...receiptFields,
          packClosed: fullyRefunded
            ? sessionPack?.status === "refunded"
            : false,
          // Pack status alone cannot prove whether the workspace ended.
          workspaceEnded: null,
          customReason: "Refunded by PayPal",
        });
      });

      await reportInfo({
        source: "inngest:process-paypal-refund",
        message: "Refund already recorded; skipping money/close-out steps",
        level: "info",
        context: {
          captureId,
          refundId,
          paymentId: payment._id,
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

    const fullyRefunded = updatedPayment.status === "refunded";
    let packClosed: boolean | null = fullyRefunded ? null : false;
    let workspaceEnded: boolean | null = fullyRefunded ? null : false;

    if (fullyRefunded && sessionPack) {
      // One shared close-out decides whether the pack closes, keeps carried
      // credits, or removes rolled-over credits. It also releases the seat and
      // restores inventory, so the admin and webhook paths cannot each restore
      // a seat for the same refund.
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
        source: "inngest:process-paypal-refund",
        provider: "paypal",
        payment: updatedPayment,
        sessionPack,
        refundAmount: delta.toFixed(2),
        refundType: fullyRefunded ? "full" : "partial",
        ...receiptFields,
        packClosed,
        workspaceEnded,
        customReason: "Refunded by PayPal",
      });
    });

    await step.run("sync-order-updated", async () => {
      await inngest.send({
        name: "data.sync/order.updated",
        data: {
          id: updatedPayment.orderId,
          // A partial refund leaves the order paid; the payment carries the
          // refunded total.
          status: fullyRefunded ? "refunded" : "paid",
          updatedAt: Date.now(),
        },
      });
    });

    return {
      success: true,
      fullyRefunded,
      sessionPackId: sessionPack?._id ?? null,
      paymentId: payment._id,
      refundedAmount: updatedPayment.refundedAmount,
    };
  }
);
