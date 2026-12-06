import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { inngest } from "@/inngest/client";
import { stripe } from "@/lib/stripe";
import { reportError, reportInfo } from "@/lib/observability";
import { convexServerCall } from "@/lib/convex-server-call";
import { isNonProductionDeployment } from "@/lib/env";
import { sendOpsAlert } from "@/lib/ops-alerts";

type WebhookEventLog = {
  id: string;
  duplicate: boolean;
  status?: string;
} | null;

async function recordStripeEvent(event: Stripe.Event): Promise<WebhookEventLog> {
  try {
    return await convexServerCall<{
      id: string;
      duplicate: boolean;
      status?: string;
    }>("/webhook-events/record",
      {
        provider: "stripe",
        providerEventId: event.id,
        type: event.type,
      }
    );
  } catch (error) {
    // Observability only: never block a verified delivery because the ledger
    // write failed. Inngest ids and downstream idempotency still apply.
    await reportError({
      source: "webhooks/stripe",
      error,
      message: "Failed to record webhook event; continuing",
      level: "warn",
      context: { eventId: event.id, eventType: event.type },
    });
    return null;
  }
}

async function markStripeEvent(
  id: string | undefined,
  status: "processed" | "dispatch_failed",
  errorSummary?: string
): Promise<void> {
  if (!id) return;
  try {
    await convexServerCall("/webhook-events/mark", {
      id,
      status,
      ...(errorSummary ? { errorSummary } : {}),
    });
  } catch {
    // The delivery already happened; the ledger is a diagnostic.
  }
}

/**
 * POST /api/webhooks/stripe
 * Handles Stripe webhook events for payment processing.
 * Processes checkout.session.completed (creates session pack) and
 * charge.refunded (triggers refund flow) events. Verifies webhook
 * signature before processing. Events are dispatched to Inngest
 * for async processing. The test bypass is available only on
 * non-production deployments and requires both the flag and the
 * shared key.
 */
export async function POST(req: NextRequest) {
  // Test bypass for CI and integration tests.
  // Requires TEST_WEBHOOK_BYPASS=true, a configured TEST_WEBHOOK_BYPASS_KEY,
  // BOTH headers (x-test-bypass: 1, x-test-bypass-key), and a non-production
  // deployment. Any of those missing falls through to signature verification.
  if (
    isNonProductionDeployment() &&
    process.env.TEST_WEBHOOK_BYPASS === "true" &&
    typeof process.env.TEST_WEBHOOK_BYPASS_KEY === "string" &&
    process.env.TEST_WEBHOOK_BYPASS_KEY.length > 0 &&
    req.headers.get("x-test-bypass") === "1" &&
    req.headers.get("x-test-bypass-key") === process.env.TEST_WEBHOOK_BYPASS_KEY
  ) {
    try {
      const payload = await req.json();
      const type: string | undefined = (payload && payload.type) || undefined;

      if (type === "checkout.session.completed") {
        const session = payload.data?.object;
        const orderId = session?.metadata?.order_id;
        const userId = session?.metadata?.user_id;
        const packId = session?.metadata?.pack_id;
        const sessionId = session?.id;
        if (!orderId || !userId || !packId || !sessionId) {
          return NextResponse.json(
            { received: true, bypass: true, skipped: "missing_metadata" },
            { status: 200 }
          );
        }
        await inngest.send({
          id: `stripe-checkout-${sessionId}`,
          name: "stripe/checkout.session.completed",
          data: { sessionId, orderId, userId, packId },
        });
        return NextResponse.json({ received: true, bypass: true });
      }

      if (type === "charge.refunded") {
        const charge = payload.data?.object;
        const paymentIntentId = charge?.payment_intent;
        const chargeId = charge?.id;
        if (!paymentIntentId) {
          return NextResponse.json(
            { received: true, bypass: true, skipped: "missing_payment_intent" },
            { status: 200 }
          );
        }
        if (!chargeId) {
          return NextResponse.json({ error: "Missing charge id in bypass payload" }, { status: 400 });
        }
        await inngest.send({
          id: `stripe-refund-${chargeId}-${payload?.data?.object?.amount_refunded ?? "full"}`,
          name: "stripe/charge.refunded",
          data: {
            chargeId,
            paymentIntentId,
            // Cumulative refunded amount in cents when the caller supplies it;
            // downstream treats `undefined` as "full refund" for backward
            // compatibility with older test payloads.
            amountRefunded:
              typeof payload?.data?.object?.amount_refunded === "number"
                ? payload.data.object.amount_refunded
                : undefined,
            chargeAmount:
              typeof payload?.data?.object?.amount === "number"
                ? payload.data.object.amount
                : undefined,
          },
        });
        return NextResponse.json({ received: true, bypass: true });
      }

      return NextResponse.json({ received: true, bypass: true, message: "Unhandled event type" });
    } catch (err) {
      await reportError({
        source: "webhooks/stripe",
        error: err,
        message: "Bypass processing error",
        level: "error",
      });
      return NextResponse.json({ error: "Bypass failed" }, { status: 500 });
    }
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    await reportError({
      source: "webhooks/stripe",
      error: new Error("STRIPE_WEBHOOK_SECRET environment variable is not set"),
      message: "Webhook configuration error",
      level: "error",
    });
    return NextResponse.json(
      { error: "Webhook configuration error" },
      { status: 500 }
    );
  }
  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "No signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  const stripeMode = process.env.STRIPE_SECRET_KEY?.startsWith("sk_live")
    ? "live"
    : "test";

  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    await reportError({
      source: "webhooks/stripe",
      error: err,
      message: "Webhook signature verification failed",
      level: "error",
      context: {
        signature: signature?.slice(0, 20) + "...",
        stripeMode,
      },
    });
    await sendOpsAlert({
      severity: "warning",
      event: "stripe.webhook.signature_invalid",
      message: `Stripe rejected a webhook signature; this host uses ${stripeMode} keys — check that the matching ${stripeMode}-mode endpoint points here and its secret is current`,
      source: "webhooks/stripe",
      context: { stripeMode },
      // One alert per secret problem, not per forged request.
      dedupeKey: "stripe.webhook.signature_invalid",
    });
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Durable delivery log. A duplicate is acknowledged but not dispatched
  // again; Inngest ids remain the second line of defence.
  const eventLog = await recordStripeEvent(event);
  // Only suppress a delivery that was actually processed. A row left in
  // `received`/`dispatch_failed` means the previous dispatch did not complete;
  // the provider retry must be allowed to try again (the Inngest id dedupes).
  if (eventLog?.duplicate && eventLog.status === "processed") {
    return NextResponse.json({
      received: true,
      duplicate: true,
      eventId: event.id,
    });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object as Stripe.Checkout.Session;

        const orderId = session.metadata?.order_id;
        const userId = session.metadata?.user_id;
        const packId = session.metadata?.pack_id;
        const studentEmail = session.customer_details?.email || undefined;

        if (!orderId || !userId || !packId) {
          if (event.livemode) {
            await reportError({
              source: "webhooks/stripe",
              error: new Error("Missing required metadata in live mode checkout session"),
              message: "Missing required metadata in checkout session - returning 400 for retry",
              level: "error",
              context: { orderId, userId, packId, sessionId: session.id },
            });
            return NextResponse.json(
              { error: "Missing required metadata" },
              { status: 400 }
            );
          }
          await reportError({
            source: "webhooks/stripe",
            error: new Error("Missing required metadata in test mode checkout session"),
            message: "Missing required metadata in checkout session - skipping processing",
            level: "warn",
            context: { orderId, userId, packId, sessionId: session.id },
          });
          return NextResponse.json(
            { received: true, skipped: "missing_metadata" },
            { status: 200 }
          );
        }

        await inngest.send({
          // Dedupe a redelivery of the same session.
          id: `stripe-checkout-${session.id}`,
          name: "stripe/checkout.session.completed",
          data: {
            sessionId: session.id,
            orderId,
            userId,
            packId,
            studentEmail,
          },
        });
        await markStripeEvent(eventLog?.id, "processed");

        await reportInfo({
          source: "webhooks/stripe",
          message: `Sent checkout.session.completed event to Inngest for order ${orderId}`,
          context: { orderId, sessionId: session.id, studentEmail },
        });
        return NextResponse.json({ received: true, eventId: event.id });
      }

      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        const rawPaymentIntent = charge.payment_intent;
        const paymentIntentId =
          typeof rawPaymentIntent === "string" ? rawPaymentIntent : rawPaymentIntent?.id ?? null;

        if (!paymentIntentId) {
          if (event.livemode) {
            await reportError({
              source: "webhooks/stripe",
              error: new Error("Missing payment_intent in live mode charge refund event"),
              message: "Missing payment_intent in charge refund event - returning 400 for retry",
              level: "error",
              context: { chargeId: charge.id },
            });
            return NextResponse.json(
              { error: "Missing payment_intent" },
              { status: 400 }
            );
          }
          await reportError({
            source: "webhooks/stripe",
            error: new Error("Missing payment_intent in test mode charge refund event"),
            message: "Missing payment_intent in charge refund event - skipping processing",
            level: "warn",
            context: { chargeId: charge.id },
          });
          return NextResponse.json(
            { received: true, skipped: "missing_payment_intent" },
            { status: 200 }
          );
        }

        // The newest refund on the charge. Used to key the receipt per refund
        // (never on the cumulative total) and to let a zero-delta echo resend
        // a receipt whose first send failed.
        const latestRefund = [...(charge.refunds?.data ?? [])].sort(
          (a, b) => b.created - a.created
        )[0];

        await inngest.send({
          // The Stripe event id distinguishes two partial refunds on one
          // charge (a charge-id key would collide when `refunds` is absent)
          // and is stable across a redelivery of the same event.
          id: `stripe-refund-${event.id}`,
          name: "stripe/charge.refunded",
          data: {
            chargeId: charge.id,
            paymentIntentId,
            // `amount_refunded` on the charge is CUMULATIVE (all refunds to
            // date), not the delta for this event. Downstream diffs it against
            // the amount already recorded on the payment.
            amountRefunded: charge.amount_refunded,
            chargeAmount: charge.amount,
            refundId: latestRefund?.id,
            refundAmount:
              typeof latestRefund?.amount === "number"
                ? (latestRefund.amount / 100).toFixed(2)
                : undefined,
          },
        });

        await markStripeEvent(eventLog?.id, "processed");
        await reportInfo({
          source: "webhooks/stripe",
          message: `Sent charge.refunded event to Inngest for charge ${charge.id}`,
          context: { chargeId: charge.id, paymentIntentId },
        });
        return NextResponse.json({ received: true, eventId: event.id });
      }

      case "charge.refund.updated": {
        // A refund's status can change after creation (pending → succeeded,
        // or → failed/canceled). We do not act on the Refund object itself:
        // we re-read the parent charge so the cumulative `amount_refunded`
        // stays the single source of truth, and re-emit the same event the
        // `charge.refunded` handler uses. The downstream handler is
        // idempotent on the cumulative amount, so re-delivery is safe.
        const refund = event.data.object as Stripe.Refund;
        if (refund.status !== "succeeded") {
          return NextResponse.json({ received: true, ignored: refund.status });
        }

        const chargeId =
          typeof refund.charge === "string" ? refund.charge : refund.charge?.id;
        if (!chargeId) {
          return NextResponse.json({ received: true, skipped: "missing_charge" });
        }

        const charge = await stripe.charges.retrieve(chargeId);
        const rawPaymentIntent = charge.payment_intent;
        const paymentIntentId =
          typeof rawPaymentIntent === "string"
            ? rawPaymentIntent
            : rawPaymentIntent?.id ?? null;

        if (!paymentIntentId) {
          return NextResponse.json({ received: true, skipped: "missing_payment_intent" });
        }

        await inngest.send({
          // Unique per event; the downstream worker is idempotent on the
          // cumulative amount for a charge.refund.updated re-emission.
          id: `stripe-refund-${event.id}`,
          name: "stripe/charge.refunded",
          data: {
            chargeId: charge.id,
            paymentIntentId,
            amountRefunded: charge.amount_refunded,
            chargeAmount: charge.amount,
            refundId: refund.id,
            refundAmount: (refund.amount / 100).toFixed(2),
          },
        });

        await markStripeEvent(eventLog?.id, "processed");
        await reportInfo({
          source: "webhooks/stripe",
          message: `Re-emitted cumulative refund for charge ${charge.id}`,
          context: { chargeId: charge.id, paymentIntentId, refundId: refund.id },
        });
        return NextResponse.json({ received: true, eventId: event.id });
      }

      default:
        await reportInfo({
          source: "webhooks/stripe",
          message: `Unhandled event type: ${event.type}`,
          context: { eventType: event.type, eventId: event.id },
        });
        return NextResponse.json({ received: true });
    }
  } catch (error) {
    await markStripeEvent(
      eventLog?.id,
      "dispatch_failed",
      error instanceof Error ? error.message : String(error)
    );
    await reportError({
      source: "webhooks/stripe",
      error,
      message: "Webhook processing error",
      level: "error",
      context: { eventType: event?.type },
    });
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}

export const runtime = "nodejs";
