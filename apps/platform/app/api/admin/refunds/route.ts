import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { Doc, Id } from "@/convex/_generated/dataModel";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { stripe } from "@/lib/stripe";
import { createPayPalRefund } from "@mentorships/payments";
import { sendRefundNotification } from "@/lib/emails/refund-notification";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportError } from "@/lib/observability";

const refundReasons = [
  "Duplicate",
  "Fraudulent",
  "Requested by customer",
  "Other",
] as const;

const createRefundSchema = z.object({
  paymentId: z.string(),
  refundType: z.enum(["full", "partial"]),
  amount: z.string().optional(),
  reason: z.enum(refundReasons),
  customReason: z.string().max(500).optional(),
  /**
   * Client-generated idempotency key for this refund intent. It must stay the
   * same across retries of the same submission. Deriving the key from mutable
   * payment state (the route's old behaviour) was unsafe: once the webhook
   * recorded the refund, a retry computed a different key and refunded again.
   */
  idempotencyKey: z.string().trim().min(8).max(200).optional(),
});

type RefundInput = z.infer<typeof createRefundSchema>;

/**
 * POST /api/admin/refunds
 * Process a refund for a payment
 * 
 * Allows full or partial refunds for both Stripe and PayPal payments.
 * Sends refund notification email to the student.
 */
export async function POST(req: NextRequest) {
  try {
    await requireRoleForApi("admin");

    const body = await req.json();
    const validationResult = createRefundSchema.safeParse(body);

    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid request", details: validationResult.error.issues },
        { status: 400 }
      );
    }

    const {
      paymentId,
      refundType,
      amount,
      reason,
      customReason,
      idempotencyKey,
    } = validationResult.data as RefundInput;

    // The refund route is already admin-gated above, but Convex also needs the
    // caller's Clerk identity: `getPaymentById` returns null without one (which
    // surfaced as "Payment not found" for payments the Admin Details view could
    // see), and `adminProcessRefund` independently requires an admin identity.
    const convex = await getAuthenticatedConvexClient();

    const payment = await convex.query(api.payments.getPaymentById, {
      id: paymentId as Id<"payments">,
    });

    if (!payment) {
      return NextResponse.json(
        { error: "Payment not found" },
        { status: 404 }
      );
    }

    if (payment.status === "refunded") {
      return NextResponse.json(
        { error: "Payment has already been refunded" },
        { status: 400 }
      );
    }

    if (payment.status === "failed") {
      return NextResponse.json(
        { error: "Cannot refund a failed payment" },
        { status: 400 }
      );
    }

    const originalAmount = parseFloat(payment.amount);
    let refundAmount: number;

    if (refundType === "partial") {
      if (!amount) {
        return NextResponse.json(
          { error: "Amount is required for partial refunds" },
          { status: 400 }
        );
      }
      refundAmount = parseFloat(amount);

      const previouslyRefunded = payment.refundedAmount
        ? parseFloat(payment.refundedAmount)
        : 0;

      const remainingRefundable = originalAmount - previouslyRefunded;

      if (refundAmount > remainingRefundable) {
        return NextResponse.json(
          {
            error: `Refund amount exceeds remaining refundable amount (${remainingRefundable.toFixed(2)})`,
          },
          { status: 400 }
        );
      }
    } else {
      const previouslyRefunded = payment.refundedAmount
        ? parseFloat(payment.refundedAmount)
        : 0;
      refundAmount = originalAmount - previouslyRefunded;
    }

    if (refundAmount <= 0) {
      return NextResponse.json(
        { error: "Invalid refund amount" },
        { status: 400 }
      );
    }

    const refundAmountStr = refundAmount.toFixed(2);
    const currency = payment.currency || "usd";
    const priorRefunded = payment.refundedAmount
      ? parseFloat(payment.refundedAmount)
      : 0;

    let providerRefundId: string | null = null;

    // Prefer the client's stable key for this refund intent. It survives
    // retries, which is what makes "retry" safe: the provider returns the
    // original refund instead of issuing a second one.
    //
    // The fallback is deterministic but depends on `priorRefunded`, so it is
    // only a last resort for non-UI callers: if the webhook records the refund
    // between a failed attempt and a retry, the key changes and a retry would
    // refund again. The admin UI always sends a key.
    const idemKey =
      idempotencyKey && idempotencyKey.length > 0
        ? idempotencyKey
        : `refund:${paymentId}:${refundType}:${refundAmountStr}:${priorRefunded.toFixed(2)}`;

    if (payment.provider === "stripe") {
      try {
        // Idempotency avoids duplicate refunds on retries.
        const refund = await stripe.refunds.create(
          {
            payment_intent: payment.providerPaymentId,
            amount: Math.round(refundAmount * 100),
            reason:
              reason === "Fraudulent"
                ? "fraudulent"
                : reason === "Duplicate"
                ? "duplicate"
                : "requested_by_customer",
          },
          { idempotencyKey: idemKey }
        );
        providerRefundId = refund.id;
      } catch (stripeError) {
        console.error("Stripe refund failed:", stripeError);
        return NextResponse.json(
          { error: "Failed to process Stripe refund" },
          { status: 500 }
        );
      }
    } else {
      try {
        // Without `PayPal-Request-Id`, two concurrent partials read the same
        // `priorRefunded` and both succeed at PayPal, moving money twice.
        const refund = await createPayPalRefund(
          payment.providerPaymentId,
          refundAmountStr,
          currency.toUpperCase(),
          undefined,
          { paypalRequestId: idemKey }
        );
        providerRefundId = refund.id || null;
      } catch (paypalError) {
        console.error("PayPal refund failed:", paypalError);
        return NextResponse.json(
          { error: "Failed to process PayPal refund" },
          { status: 500 }
        );
      }
    }

    // The provider has moved the money by this point. If recording it fails,
    // retry a couple of times: the provider call above is idempotent on the
    // same key, so a later retry of the whole request returns the same refund
    // and can safely record it instead of moving money again.
    let updatedPayment: Doc<"payments"> | null = null;
    let recordError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        updatedPayment = await convex.mutation(api.payments.adminProcessRefund, {
          paymentId: paymentId as Id<"payments">,
          refundAmount: refundAmountStr,
          // The provider will echo this refund on its webhook; recording the id
          // here makes that echo a no-op instead of a second refund.
          providerRefundId: providerRefundId ?? undefined,
        });
        recordError = null;
        break;
      } catch (error) {
        recordError = error;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
        }
      }
    }

    if (!updatedPayment) {
      // Money moved but the ledger did not record it. Surface the provider id
      // so support can reconcile, and let the admin retry: the shared
      // idempotency key makes that retry safe.
      await reportError({
        source: "admin/refunds",
        error: recordError,
        message:
          "Provider refund succeeded but recording it failed; retry is safe (idempotent)",
        level: "error",
        context: {
          paymentId,
          provider: payment.provider,
          providerRefundId,
          refundAmount: refundAmountStr,
          idempotencyKey: idemKey,
        },
      });
      return NextResponse.json(
        {
          error:
            "The refund went through at the provider but could not be recorded. " +
            "Retry this refund from the same dialog so the same request id is " +
            "reused and the provider returns the original refund instead of " +
            "issuing a second one.",
          providerRefundId,
        },
        { status: 500 }
      );
    }

    // Close out the booking when the refund is complete. Previously the admin
    // route touched only the payment, order, and email, so a fully refunded
    // student kept their session pack, kept occupying an instructor seat, and
    // left the inventory decremented — while the provider-webhook path did the
    // opposite. Both paths now produce the same end state.
    //
    // Best-effort after the provider refund has already been issued: a failure
    // here must not report the refund as failed (that would invite a retry and
    // a double refund). It is logged and returned so support can finish by hand.
    let bookingClosedOut = false;
    // Whether the close-out actually ran (vs. no pack / an error), and whether
    // it released the seat + ended the workspace. A rolled-over pack closes
    // without ending the newer pack's workspace, so these are separate.
    let closeOutKnown = false;
    let workspaceEnded: boolean | null = null;
    // Fetched once: the close-out below and the receipt email both use it.
    let sessionPack: any = null;
    try {
      sessionPack = await convexServerCall<any>("/session-packs/get-by-payment-id", {
        paymentId,
      });
    } catch (packError) {
      console.error("Refund recorded but the pack lookup failed:", packError);
    }

    if (updatedPayment?.status === "refunded") {
      try {
        if (sessionPack) {
          // Shared with the provider webhook. It owns the pack state, seat
          // release, and inventory restore, and is idempotent — so the admin
          // and webhook paths cannot each restore a seat for the same refund.
          const closeOut = await convexServerCall<any>("/session-packs/refund-closeout", {
            sessionPackId: sessionPack._id,
          });
          bookingClosedOut = Boolean(closeOut?.closed);
          closeOutKnown = true;
          // `alreadyClosed` means an earlier close-out did the work; we cannot
          // verify the workspace from here, so leave it unknown.
          workspaceEnded = closeOut?.alreadyClosed
            ? null
            : closeOut?.closed
              ? Boolean(closeOut.seatReleased)
              : false;
        }
      } catch (closeOutError) {
        console.error("Refund recorded but booking close-out failed:", closeOutError);
      }
    }

    // Resolve the student from the ORDER OWNER (Clerk id / `email:`
    // placeholder), not from the Convex `users` row. An order placed before the
    // guest-buyer upsert existed has no row, and the old check silently skipped
    // the receipt — which is what happened to refund 3YC92431KK770832H.
    const refundedTotal =
      updatedPayment?.refundedAmount ?? payment.refundedAmount ?? refundAmountStr;
    const remainingRefundable = Math.max(
      0,
      Number(payment.amount) - Number(refundedTotal)
    ).toFixed(2);

    try {
      await sendRefundNotification({
        source: "admin/refunds",
        provider: payment.provider,
        payment: updatedPayment ?? payment,
        sessionPack,
        // This route refunds `refundAmountStr` for this request.
        refundAmount: refundAmountStr,
        // A "partial" amount equal to the remaining balance fully refunds and
        // closes the pack, so use the resulting payment state, not the form.
        refundType: updatedPayment?.status === "refunded" ? "full" : "partial",
        originalAmount: payment.amount,
        refundedTotal,
        remainingRefundable,
        packClosed: closeOutKnown ? bookingClosedOut : undefined,
        workspaceEnded: closeOutKnown ? workspaceEnded : undefined,
        customReason:
          reason === "Other"
            ? customReason || "Refund requested"
            : reason,
        providerReference: providerRefundId,
        refundId: providerRefundId ?? null,
        // Same key the PayPal webhook echo uses, scoped to this provider
        // refund id — never to the payment's cumulative refunded amount.
        idempotencyKey: providerRefundId
          ? `refund-email:${paymentId}:${providerRefundId}`
          : `refund-email:${paymentId}:${refundAmountStr}`,
      });
    } catch (emailError) {
      console.error("Failed to send refund email:", emailError);
    }

    return NextResponse.json({
      success: true,
      message: "Refund processed successfully",
      refund: {
        paymentId,
        amount: refundAmountStr,
        currency,
        type: refundType,
        reason,
        customReason: customReason || null,
        providerRefundId,
        provider: payment.provider,
        bookingClosedOut,
      },
    });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden: Admin role required" }, { status: 403 });
    }

    console.error("Error processing refund:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to process refund" },
      { status: 500 }
    );
  }
}
