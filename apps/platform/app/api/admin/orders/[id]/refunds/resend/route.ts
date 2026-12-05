import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { convexServerCall } from "@/lib/convex-server-call";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { sendRefundNotification } from "@/lib/emails/refund-notification";
import type { Id } from "@/convex/_generated/dataModel";

const resendSchema = z.object({
  paymentId: z.string().min(1),
});

/**
 * POST /api/admin/orders/[id]/refunds/resend
 *
 * Deliberate, admin-triggered re-send of a refund receipt for one payment on
 * this order. Unlike the automatic paths, this must actually send even if a
 * receipt went out before, so it uses a fresh idempotency key.
 *
 * The receipt covers the refunded total recorded on the payment; per-refund
 * amounts are not stored, so a payment with several partial refunds shows the
 * cumulative figure. For the single-refund case (including the lost 9:02 AM
 * email) it is exact.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const parsed = resendSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "paymentId is required" }, { status: 400 });
    }

    const convex = await getAuthenticatedConvexClient();
    const payment = await convex.query(api.payments.getPaymentById, {
      id: parsed.data.paymentId as Id<"payments">,
    });

    if (!payment) {
      return NextResponse.json({ error: "Payment not found" }, { status: 404 });
    }
    if (String(payment.orderId) !== id) {
      return NextResponse.json(
        { error: "This payment does not belong to the order" },
        { status: 409 }
      );
    }

    const refundedTotal = Number(payment.refundedAmount ?? 0);
    if (!Number.isFinite(refundedTotal) || refundedTotal <= 0) {
      return NextResponse.json(
        { error: "This payment has no recorded refund" },
        { status: 409 }
      );
    }
    const originalAmount = Number(payment.amount);
    if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
      return NextResponse.json(
        { error: "Payment amount is invalid" },
        { status: 409 }
      );
    }

    const sessionPack = await convexServerCall<any>(
      "/session-packs/get-by-payment-id",
      { paymentId: payment._id }
    ).catch(() => null);

    const refundIds = payment.providerRefundIds ?? [];
    const result = await sendRefundNotification({
      source: "admin/refund-receipt-resend",
      provider: payment.provider,
      payment: {
        _id: payment._id,
        orderId: String(payment.orderId),
        currency: payment.currency,
        refundedAmount: payment.refundedAmount,
      },
      sessionPack,
      refundAmount: refundedTotal.toFixed(2),
      refundType: payment.status === "refunded" ? "full" : "partial",
      originalAmount: payment.amount,
      refundedTotal: refundedTotal.toFixed(2),
      remainingRefundable: Math.max(0, originalAmount - refundedTotal).toFixed(2),
      // The pack's current state is verifiable; whether the workspace ended is
      // not, so do not claim it. `expired` is ambiguous (a close-out can set it
      // when carried sessions run out), so only a refunded pack is confidently
      // closed and only a close-out-kept-open active pack is confidently open.
      packClosed:
        sessionPack?.status === "refunded"
          ? true
          : sessionPack?.status === "active" &&
              sessionPack?.refundClosedAt !== undefined
            ? false
            : null,
      workspaceEnded: null,
      customReason: "Refund",
      providerReference:
        refundIds[refundIds.length - 1] ?? payment.providerPaymentId,
      // The alert identity is the latest provider refund id; the fresh send
      // idempotency key below must not change which warning gets resolved.
      // Webhook-recorded Stripe refunds may not have a provider refund id yet;
      // the cumulative total is the same fallback the alert used.
      refundId:
        refundIds[refundIds.length - 1] ?? refundedTotal.toFixed(2),
      // Deliberate send: do not dedupe against an earlier receipt.
      idempotencyKey: `refund-receipt-resend:${payment._id}:${randomUUID()}`,
    });

    if (!result.sent) {
      return NextResponse.json(
        {
          success: false,
          error:
            result.skipped === "no_email"
              ? "The order owner has no email address"
              : "Could not send the receipt",
        },
        { status: 502 }
      );
    }

    return NextResponse.json({ success: true, sent: true });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json(
        { error: "Forbidden: Admin role required" },
        { status: 403 }
      );
    }
    console.error("Failed to re-send refund receipt:", error);
    return NextResponse.json(
      { error: "Could not re-send the refund receipt" },
      { status: 500 }
    );
  }
}
