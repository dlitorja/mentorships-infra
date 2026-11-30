import { NextRequest, NextResponse } from "next/server";
import { pickInstructorName } from "@/lib/admin/refund-instructor-name";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { Id } from "@/convex/_generated/dataModel";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { stripe } from "@/lib/stripe";
import { createPayPalRefund } from "@mentorships/payments";
import { buildRefundEmail } from "@/lib/emails/refund-email";
import { sendEmail } from "@/lib/email";
import { convexServerCall } from "@/lib/convex-server-call";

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

    if (payment.provider === "stripe") {
      try {
        // Idempotency avoids duplicate refunds on retries.
        // Include priorRefunded in the key to allow distinct partial refunds of the same amount
        // to proceed as separate operations while still deduplicating true retries.
        const idemKey = `refund:${paymentId}:${refundType}:${refundAmountStr}:${priorRefunded.toFixed(2)}`;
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
        const refund = await createPayPalRefund(
          payment.providerPaymentId,
          refundAmountStr,
          currency.toUpperCase()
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

    const updatedPayment = await convex.mutation(api.payments.adminProcessRefund, {
      paymentId: paymentId as Id<"payments">,
      refundAmount: refundAmountStr,
      // The provider will echo this refund on its webhook; recording the id
      // here makes that echo a no-op instead of a second refund.
      providerRefundId: providerRefundId ?? undefined,
    });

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
    if (updatedPayment?.status === "refunded") {
      try {
        const sessionPack = await convexServerCall<any>("/session-packs/get-by-payment-id", {
          paymentId,
        });

        if (sessionPack) {
          // Shared with the provider webhook. It owns the pack state, seat
          // release, and inventory restore, and is idempotent — so the admin
          // and webhook paths cannot each restore a seat for the same refund.
          const closeOut = await convexServerCall<any>("/session-packs/refund-closeout", {
            sessionPackId: sessionPack._id,
          });
          bookingClosedOut = Boolean(closeOut?.closed);
        }
      } catch (closeOutError) {
        console.error("Refund recorded but booking close-out failed:", closeOutError);
      }
    }

    try {
      const order = await convex.query(api.orders.getOrderById, {
        id: payment.orderId as Id<"orders">,
      });

      if (order) {
        const user = await convex.query(api.users.getUserByUserId, {
          userId: order.userId,
        });

        if (user?.email) {
          // The student is a person, not an inbox: greet them by name when we
          // have one. The instructor comes from the pack this payment created —
          // "Your Instructor" made a papered-over email look automated.
          const studentName =
            [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.email;
          let instructorName = "your instructor";
          try {
            const packs = await convex.query(api.admin.getStudentsForAdmin, {
              userIds: [order.userId],
            });
            instructorName = pickInstructorName(
              (packs?.items ?? []).flatMap((student) =>
                (student.sessionPacks ?? []).map((pack) => pack.instructorName)
              )
            );
          } catch (err) {
            console.error("[admin/refunds] Could not resolve instructor name:", err);
          }

          const refundEmail = buildRefundEmail({
            studentName,
            instructorName,
            refundAmount: refundAmountStr,
            currency,
            reason,
            customReason: customReason || null,
            dashboardUrl: process.env.NEXT_PUBLIC_URL
              ? `${process.env.NEXT_PUBLIC_URL}/dashboard`
              : "https://huckleberry.art/dashboard",
            provider: payment.provider,
            providerReference: providerRefundId,
          });

          await sendEmail({
            to: user.email,
            subject: refundEmail.subject,
            html: refundEmail.html,
            text: refundEmail.text,
            headers: refundEmail.headers,
            kind: "transactional",
          });
        }
      }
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
