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
  } catch (error) {
    // The delivery already happened (or was already recorded), so this is a
    // diagnostic update, not a reason to return 500 to Stripe. Do not discard
    // the Convex error, though: it explains a stale `received` row.
    await reportError({
      source: "webhooks/stripe",
      error,
      message: "Failed to mark webhook event status; delivery already recorded",
      level: "warn",
      context: { webhookEventId: id, status },
    });
  }
}

/** Exact marker the staging smoke suite uses for its negative signature test. */
const SYNTHETIC_PROBE_SIGNATURE = "t=1,v1=deadbeef";
const SYNTHETIC_PROBE_EVENT_TYPE = "checkout.session.completed";
const SYNTHETIC_PROBE_SOURCE = "tests/staging/staging-smoke.spec.ts";

/**
 * Best-effort read of the unverified body for diagnostics. Signature
 * verification happens separately; these values are never trusted for
 * routing, only for naming what the rejected delivery claimed to be.
 */
function unverifiedSummary(body: string): {
  eventId?: string;
  eventType?: string;
} {
  try {
    const parsed = JSON.parse(body) as { id?: unknown; type?: unknown };
    return {
      eventId:
        typeof parsed?.id === "string" ? parsed.id.slice(0, 120) : undefined,
      eventType:
        typeof parsed?.type === "string"
          ? parsed.type.slice(0, 120)
          : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Endpoint/account ids are not present in a Stripe webhook request. They can
 * be supplied per secret so alerts name the endpoint when the deployment is
 * configured with them; on an unverified delivery they stay null, and the
 * alert still lists the secret names that were tried.
 */
function endpointForSecret(secretName: string | null): {
  endpointId?: string;
  accountId?: string;
} {
  if (secretName === "STRIPE_WEBHOOK_SECRET_KAJABI") {
    return {
      endpointId: process.env.STRIPE_WEBHOOK_ENDPOINT_ID_KAJABI,
      accountId: process.env.STRIPE_ACCOUNT_ID_KAJABI,
    };
  }
  if (secretName === "STRIPE_WEBHOOK_SECRET") {
    return {
      endpointId: process.env.STRIPE_WEBHOOK_ENDPOINT_ID,
      accountId: process.env.STRIPE_ACCOUNT_ID,
    };
  }
  return {};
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

      if (type === "invoice.payment_failed") {
        const invoice = payload.data?.object;
        const invoiceId = invoice?.id;
        if (!invoiceId) {
          return NextResponse.json(
            { received: true, bypass: true, skipped: "missing_invoice_id" },
            { status: 200 }
          );
        }
        await inngest.send({
          id: `stripe-invoice-failed-${invoiceId}`,
          name: "stripe/invoice.payment_failed",
          data: {
            invoiceId,
            livemode: typeof payload?.livemode === "boolean" ? payload.livemode : false,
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

  const platformWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!platformWebhookSecret) {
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

  // The platform account and the Kajabi connected account each have their own
  // endpoint and signing secret. Try every configured secret so a delivery
  // from either endpoint verifies; existing platform events keep working when
  // the Kajabi secret is unset.
  const webhookSecrets: Array<{ name: string; secret: string }> = [
    { name: "STRIPE_WEBHOOK_SECRET", secret: platformWebhookSecret },
  ];
  const kajabiWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET_KAJABI;
  if (kajabiWebhookSecret) {
    webhookSecrets.push({
      name: "STRIPE_WEBHOOK_SECRET_KAJABI",
      secret: kajabiWebhookSecret,
    });
  }

  const body = await req.text();
  const signature = req.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "No signature" }, { status: 400 });
  }

  let event: Stripe.Event | null = null;
  let matchedSecret: string | null = null;
  let signatureError: unknown = null;
  const stripeMode = process.env.STRIPE_SECRET_KEY?.startsWith("sk_live")
    ? "live"
    : "test";

  for (const candidate of webhookSecrets) {
    try {
      event = stripe.webhooks.constructEvent(body, signature, candidate.secret);
      matchedSecret = candidate.name;
      break;
    } catch (err) {
      // Keep the last error for reporting; a failure against one endpoint's
      // secret is expected when the other endpoint sent the event.
      signatureError = err;
    }
  }

  if (!event) {
    const unverified = unverifiedSummary(body);
    // Exact known-good marker from the staging smoke suite; a forged prod
    // delivery must never be labelled expected.
    // Vercel sets NODE_ENV=production on every deployment, so
    // isNonProductionDeployment() alone is false on the staging custom
    // environment. VERCEL_TARGET_ENV carries the custom environment name.
    const expectedProbe =
      (isNonProductionDeployment() ||
        process.env.VERCEL_TARGET_ENV === "staging") &&
      signature === SYNTHETIC_PROBE_SIGNATURE &&
      unverified.eventType === SYNTHETIC_PROBE_EVENT_TYPE;
    const endpoint =
      matchedSecret !== null
        ? endpointForSecret(matchedSecret)
        : webhookSecrets.length === 1
          ? endpointForSecret(webhookSecrets[0]!.name)
          : {};
    const alertContext = {
      signature: signature?.slice(0, 20) + "...",
      stripeMode,
      signingCandidatesTried: webhookSecrets.map((candidate) => candidate.name),
      eventId: unverified.eventId ?? null,
      eventType: unverified.eventType ?? null,
      endpointId: endpoint.endpointId ?? null,
      accountId: endpoint.accountId ?? null,
      expectedProbe,
      ...(expectedProbe
        ? {
            probeSource: SYNTHETIC_PROBE_SOURCE,
            probeReason:
              "deliberate invalid signature (t=1,v1=deadbeef) with checkout.session.completed",
          }
        : {}),
    };

    await reportError({
      source: "webhooks/stripe",
      error: signatureError,
      message: "Webhook signature verification failed",
      level: "error",
      context: alertContext,
    });
    await sendOpsAlert({
      severity: "warning",
      event: "stripe.webhook.signature_invalid",
      message: expectedProbe
        ? "EXPECTED — staging smoke probe, no action needed: the staging smoke suite deliberately sent an invalid Stripe signature and the route rejected it."
        : `Stripe rejected a webhook signature; this host uses ${stripeMode} keys — check that the matching ${stripeMode}-mode endpoint points here and its secret is current`,
      source: "webhooks/stripe",
      context: alertContext,
      // Keep probe and real-failure dedupe keys separate so an expected probe
      // can never suppress a real signature alert in the same window.
      dedupeKey: expectedProbe
        ? "stripe.webhook.signature_invalid:expected-probe"
        : "stripe.webhook.signature_invalid",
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

      case "invoice.payment_failed": {
        const invoice = event.data.object as Stripe.Invoice;

        // Stripe always sets `livemode` on a delivered event. If it is absent,
        // ask Stripe to retry rather than guessing which account this is.
        if (typeof event.livemode !== "boolean") {
          await reportError({
            source: "webhooks/stripe",
            error: new Error("Missing livemode in invoice.payment_failed event"),
            message: "Missing livemode in invoice payment failure event - returning 400 for retry",
            level: "error",
            context: { invoiceId: invoice.id },
          });
          return NextResponse.json(
            { error: "Missing livemode" },
            { status: 400 }
          );
        }

        // Production only receives live-mode deliveries. A test-mode event on
        // the production host means the endpoint or key is misconfigured, so
        // acknowledge it without paging ops. Staging still processes test-mode
        // events so the flow can be exercised with the Stripe CLI.
        if (!event.livemode && !isNonProductionDeployment()) {
          await reportError({
            source: "webhooks/stripe",
            error: new Error("Test-mode invoice.payment_failed on production"),
            message: "Test-mode invoice payment failure event skipped on production",
            level: "warn",
            context: { invoiceId: invoice.id },
          });
          return NextResponse.json(
            { received: true, skipped: "test_mode" },
            { status: 200 }
          );
        }

        await inngest.send({
          // One worker run per invoice; retries from Stripe reuse the id.
          id: `stripe-invoice-failed-${invoice.id}`,
          name: "stripe/invoice.payment_failed",
          data: { invoiceId: invoice.id, livemode: event.livemode },
        });

        await markStripeEvent(eventLog?.id, "processed");
        await reportInfo({
          source: "webhooks/stripe",
          message: `Sent invoice.payment_failed event to Inngest for invoice ${invoice.id}`,
          context: {
            invoiceId: invoice.id,
            livemode: event.livemode,
            signatureSecret: matchedSecret,
          },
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
