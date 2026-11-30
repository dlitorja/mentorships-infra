import { NextRequest, NextResponse } from "next/server";
import { getPayPalOrder } from "@mentorships/payments";
import { convexServerCall } from "@/lib/convex-server-call";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { inngest } from "@/inngest/client";
import { stripe } from "@/lib/stripe";

/**
 * POST /api/admin/orders/[id]/reconcile
 *
 * Re-sends fulfilment for a stuck pending order after checking the provider
 * directly. Covers a lost Inngest event or a webhook that was acknowledged but
 * never processed; every fulfilment step is idempotent, and the event id is
 * unique per reconciliation so Inngest does not dedupe it against the original.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const suppliedProviderOrderId =
      typeof body?.providerOrderId === "string" && body.providerOrderId.trim()
        ? body.providerOrderId.trim()
        : null;

    let order = await convexServerCall<any>("/orders/get-by-id-internal", {
      id,
    });
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    if (order.status === "paid") {
      return NextResponse.json({ alreadyFulfilled: true });
    }
    // Older orders (and any order created before providerOrderId existed) can
    // be recovered by pasting the PayPal order id / Stripe session id from the
    // provider dashboard.
    if (!order.providerOrderId && suppliedProviderOrderId) {
      order = await convexServerCall("/orders/set-provider-order", {
        id,
        providerOrderId: suppliedProviderOrderId,
      });
    }

    if (!order?.providerOrderId) {
      return NextResponse.json(
        { error: "No provider order id stored for this order" },
        { status: 409 }
      );
    }

    const providerOrderId = String(order.providerOrderId);

    if (order.provider === "paypal") {
      const paypalOrder = await getPayPalOrder(providerOrderId);
      const status = (paypalOrder as any)?.status ?? "UNKNOWN";
      const capture = (paypalOrder as any)?.purchaseUnits?.[0]?.payments?.captures?.[0];

      await convexServerCall("/orders/record-reconciliation", {
        id,
        providerStatus: `${status}/${capture?.status ?? "no_capture"}`,
      });

      if (status !== "COMPLETED" || capture?.status !== "COMPLETED" || !capture?.id) {
        return NextResponse.json(
          {
            error: `PayPal order is ${status}; capture is ${capture?.status ?? "missing"}`,
          },
          { status: 409 }
        );
      }

      const capturedCents = Math.round(Number(capture?.amount?.value ?? 0) * 100);
      const expectedCents = Math.round(Number(order.totalAmount) * 100);
      if (capturedCents !== expectedCents) {
        return NextResponse.json(
          { error: "Captured amount does not match the order" },
          { status: 409 }
        );
      }
      if (!order.productId) {
        return NextResponse.json(
          { error: "Order has no product id; cannot rebuild the pack" },
          { status: 409 }
        );
      }

      await inngest.send({
        id: `paypal-reconcile-${capture.id}-${id}`,
        name: "paypal/payment.capture.completed",
        data: {
          captureId: capture.id,
          orderId: id,
          packId: order.productId,
          studentEmail: (paypalOrder as any)?.payer?.emailAddress,
        },
      });

      return NextResponse.json({ sent: true, providerStatus: "COMPLETED" });
    }

    if (order.provider === "stripe") {
      const session = await stripe.checkout.sessions.retrieve(providerOrderId);
      await convexServerCall("/orders/record-reconciliation", {
        id,
        providerStatus: session.payment_status,
      });

      if (session.payment_status !== "paid") {
        return NextResponse.json(
          { error: `Stripe session is ${session.payment_status}` },
          { status: 409 }
        );
      }

      const packId = session.metadata?.pack_id ?? order.productId;
      const userId = session.metadata?.user_id ?? order.userId;
      if (!packId || !userId) {
        return NextResponse.json(
          { error: "Session metadata is missing order/product ids" },
          { status: 409 }
        );
      }

      await inngest.send({
        id: `stripe-reconcile-${session.id}-${id}`,
        name: "stripe/checkout.session.completed",
        data: {
          sessionId: session.id,
          orderId: id,
          userId,
          packId,
          studentEmail: session.customer_details?.email ?? undefined,
        },
      });

      return NextResponse.json({ sent: true, providerStatus: "paid" });
    }

    return NextResponse.json({ error: "Unsupported provider" }, { status: 400 });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Order reconciliation failed:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Reconciliation failed" },
      { status: 502 }
    );
  }
}
