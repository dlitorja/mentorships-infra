import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { clerkClient } from "@clerk/nextjs/server";
import { getPayPalOrder } from "@mentorships/payments";
import { convexServerCall } from "@/lib/convex-server-call";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { inngest } from "@/inngest/client";
import { stripe } from "@/lib/stripe";

type BuyerRepair = { email: string; userId: string } | null;

/**
 * Upserts the Convex `users` row for an order's Clerk owner.
 *
 * Guest checkout used to write the order without a Convex row (the upsert
 * landed later), and the fulfilment worker exits on paid orders, so a rerun
 * never repaired it. Resolving the Clerk user here fixes Admin, the workspace
 * owner, and the refund receipt recipient for those orders.
 */
async function repairBuyer(order: { userId?: string }): Promise<BuyerRepair> {
  if (typeof order.userId !== "string" || !order.userId.startsWith("user_")) {
    return null;
  }

  try {
    const clerk = await clerkClient();
    const user = await clerk.users.getUser(order.userId);
    const email =
      user.emailAddresses.find(
        (entry) => entry.id === user.primaryEmailAddressId
      )?.emailAddress ?? user.emailAddresses[0]?.emailAddress;

    if (!email) return null;

    await convexServerCall("/users/create", {
      userId: order.userId,
      clerkId: order.userId,
      email,
      firstName: user.firstName ?? undefined,
      lastName: user.lastName ?? undefined,
      role: "student",
    });

    return { email, userId: order.userId };
  } catch (error) {
    console.error("Recovery could not upsert the buyer:", error);
    return null;
  }
}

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
    // A paid order with incomplete core records is exactly the case this route
    // must recover. Without `force` the paid branch below only reports state.
    const force = body?.force === true;

    let order = await convexServerCall<any>("/orders/get-by-id-internal", {
      id,
    });
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    // Older orders can predate the checkout-time buyer upsert; resolve the
    // Clerk user now so Admin stops showing "Unknown". This must run for paid
    // orders too — the fulfilment worker exits at `status === "paid"`, so the
    // only way to repair a stuck buyer record is from here.
    const buyer = await repairBuyer(order);

    if (order.status === "paid") {
      // Without `force` this only reports the real entitlement state instead of
      // pretending to send something; the worker skips a paid order whose
      // fulfilment is done (or predates the state).
      const status = await convexServerCall<any>("/orders/checkout-status", {
        id,
      }).catch(() => null);
      // A depleted or expired pack is a finished purchase, not a failed
      // fulfilment: `useSession` marks a pack depleted on its last session and
      // the expiry job marks it expired while the order stays paid.
      const packStatus = status?.packStatus;
      const packIsFinished =
        packStatus === "active" ||
        packStatus === "depleted" ||
        packStatus === "expired";

      // A finished pack can legitimately have a released seat; only an active
      // pack needs a usable seat.
      const seatIsUsable =
        packStatus !== "active" ||
        status?.seatStatus === "active" ||
        status?.seatStatus === "grace";

      const ready =
        status?.orderStatus === "paid" &&
        status?.paymentStatus === "completed" &&
        packIsFinished &&
        status?.hasWorkspace &&
        seatIsUsable;

      // Core records existing is not proof that every fulfilment step finished
      // (inventory consumption, rollover, confirmation email). Only `done` is.
      // Legacy orders have no state; `ready` is the best signal for them.
      const fulfilmentComplete =
        order.fulfilmentState === "done" ||
        (order.fulfilmentState === undefined && ready);

      if (!force || fulfilmentComplete) {
        return NextResponse.json({
          alreadyFulfilled: true,
          buyerRepaired: Boolean(buyer?.email),
          fulfilled: fulfilmentComplete,
          ...(fulfilmentComplete
            ? {}
            : {
                warning: ready
                  ? `Order is paid and its core records exist, but fulfilment state is ${order.fulfilmentState ?? "unknown"}. Use Re-send fulfilment to rebuild any missing step.`
                  : "Order is paid but its core records are incomplete (payment, pack, seat, or workspace missing). Fulfilment cannot resume automatically — check Convex for a partially-created entitlement.",
              }),
        });
      }
      // force=true and unfinished: fall through to provider verification and a
      // fresh Inngest event; the worker resumes because the state is not
      // `done`.
    }

    // Single-flight: two admins must not start two workers for one order.
    const claim = await convexServerCall<{ claimed: boolean }>(
      "/orders/claim-reconciliation",
      { id }
    );
    if (!claim?.claimed) {
      return NextResponse.json(
        { error: "A recovery is already in progress for this order" },
        { status: 409 }
      );
    }

    // Release the single-flight claim when we reject before recording a
    // provider result. Otherwise a wrong pasted id would block the corrected
    // request for the whole claim window.
    let claimHeld = true;
    async function reject(error: string, status = 409) {
      if (claimHeld) {
        await convexServerCall("/orders/release-reconciliation", { id }).catch(
          () => undefined
        );
        claimHeld = false;
      }
      return NextResponse.json({ error }, { status });
    }
    // A pasted reference is only a candidate until the provider payload proves
    // it belongs to THIS order; persisting first could attach another buyer's
    // transaction to this row.
    const candidateProviderOrderId =
      suppliedProviderOrderId ?? order.providerOrderId ?? null;

    if (!candidateProviderOrderId) {
      return reject("No provider order id stored for this order");
    }

    const providerOrderId = String(candidateProviderOrderId);

    async function persistProviderOrderIdIfChanged() {
      if (
        suppliedProviderOrderId &&
        suppliedProviderOrderId !== order.providerOrderId
      ) {
        await convexServerCall("/orders/set-provider-order", {
          id,
          providerOrderId: suppliedProviderOrderId,
        });
      }
    }

    // "Paid" is set before the payment/pack/seat/workspace steps, so it is not
    // proof that fulfilment finished. Poll the aggregate status until the
    // entitlement exists, or report that the worker is still running.
    async function finish(providerStatus: string) {
      let paidButNotReady = false;

      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const status = await convexServerCall<any>("/orders/checkout-status", {
          id,
        });

        const ready =
          status?.orderStatus === "paid" &&
          status?.paymentStatus === "completed" &&
          status?.packStatus === "active" &&
          status?.hasWorkspace &&
          (status?.seatStatus === "active" || status?.seatStatus === "grace");

        if (ready) {
          claimHeld = false;
          return NextResponse.json({
            sent: true,
            fulfilled: true,
            providerStatus,
          });
        }

        if (status?.orderStatus === "paid") paidButNotReady = true;
      }

      if (paidButNotReady) {
        claimHeld = false;
        return NextResponse.json({
          sent: true,
          fulfilled: false,
          pending: true,
          providerStatus,
          warning:
            "Payment recorded; fulfilment is still running. Refresh in a moment.",
        });
      }

      const message =
        `Provider reported ${providerStatus}, but the order is still pending after re-send. ` +
        "Check the Inngest app URL and run logs (a stale deployment URL returns 404).";
      const recorded = await convexServerCall<{ recorded: boolean }>(
        "/orders/record-fulfilment-error",
        { id, code: "fulfilment_not_started", message }
      ).catch(() => null);
      claimHeld = false;

      return NextResponse.json({
        sent: true,
        fulfilled: false,
        providerStatus,
        warning:
          recorded?.recorded === false
            ? "Order state changed; refresh the order."
            : message,
      });
    }

    if (order.provider === "paypal") {
      const paypalOrder = await getPayPalOrder(providerOrderId);
      const status = (paypalOrder as any)?.status ?? "UNKNOWN";
      const purchaseUnit = (paypalOrder as any)?.purchaseUnits?.[0];
      const capture = purchaseUnit?.payments?.captures?.[0];

      // Prove the provider order was created for this Convex order before any
      // state changes. `customId` is the JSON we wrote at checkout.
      let custom: { orderId?: string; packId?: string } | null = null;
      try {
        custom =
          typeof purchaseUnit?.customId === "string"
            ? JSON.parse(purchaseUnit.customId)
            : null;
      } catch {
        custom = null;
      }

      if (!custom || custom.orderId !== id) {
        return reject("This PayPal order does not belong to the selected order");
      }
      if (order.productId && custom.packId && custom.packId !== order.productId) {
        return reject("This PayPal order was created for a different product");
      }

      await persistProviderOrderIdIfChanged();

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
        // A deliberate recovery is a new attempt: a fixed id would be deduped
        // by Inngest after a failed run, while this route reported success.
        id: `paypal-reconcile-${capture.id}-${id}-${randomUUID()}`,
        name: "paypal/payment.capture.completed",
        data: {
          captureId: capture.id,
          orderId: id,
          packId: order.productId,
          // Explicit recovery: legacy paid orders have no fulfilmentState and
          // would otherwise be treated as already fulfilled.
          force: true,
        },
      });

      return await finish("COMPLETED");
    }

    if (order.provider === "stripe") {
      const session = await stripe.checkout.sessions.retrieve(providerOrderId);

      if (session.metadata?.order_id !== id) {
        return reject("This Stripe session does not belong to the selected order");
      }
      if (
        order.productId &&
        session.metadata?.pack_id &&
        session.metadata.pack_id !== order.productId
      ) {
        return reject("This Stripe session was created for a different product");
      }

      await persistProviderOrderIdIfChanged();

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
        id: `stripe-reconcile-${session.id}-${id}-${randomUUID()}`,
        name: "stripe/checkout.session.completed",
        data: {
          sessionId: session.id,
          orderId: id,
          userId,
          packId,
          force: true,
        },
      });

      return await finish("paid");
    }

    return reject("Unsupported provider", 400);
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
