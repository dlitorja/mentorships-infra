import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { inngest } from "@/inngest/client";
import {
  verifyPayPalWebhookSignature,
  getPayPalWebhookId,
  parsePayPalWebhookEvent,
  getPayPalOrder,
} from "@mentorships/payments";
import { reportError, reportInfo } from "@/lib/observability";
import { convexServerCall } from "@/lib/convex-server-call";
import { hasValidTestWebhookBypassKey } from "@/lib/env";
import { sendOpsAlert } from "@/lib/ops-alerts";

const paypalLinkSchema = z.object({
  rel: z.string().optional(),
  href: z.string().optional(),
});

const paymentResourceSchema = z.object({
  id: z.string(),
  /** Capture lifecycle state. Only `COMPLETED` may fulfil an order. */
  status: z.string().optional(),
  links: z.array(paypalLinkSchema).optional(),
  // Refund resources carry the amount that was actually refunded. Without it
  // the worker could only assume "full refund", which mis-recorded partials.
  amount: z
    .object({
      value: z.string().optional(),
      currency_code: z.string().optional(),
    })
    .optional(),
});

const paypalWebhookEnvelopeSchema = z.object({
  id: z.string(),
  event_type: z.string(),
  resource_type: z.string(),
  summary: z.string(),
  resource: z.record(z.string(), z.unknown()),
});

type WebhookEventLog = {
  id: string;
  duplicate: boolean;
  status?: string;
} | null;

async function recordPayPalEvent(event: {
  id: string;
  eventType: string;
}): Promise<WebhookEventLog> {
  try {
    return await convexServerCall<{
      id: string;
      duplicate: boolean;
      status?: string;
    }>("/webhook-events/record",
      {
        provider: "paypal",
        providerEventId: event.id,
        type: event.eventType,
      }
    );
  } catch (error) {
    await reportError({
      source: "webhooks/paypal",
      error,
      message: "Failed to record webhook event; continuing",
      level: "warn",
      context: { eventId: event.id, eventType: event.eventType },
    });
    return null;
  }
}

async function markPayPalEvent(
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
 * POST /api/webhooks/paypal
 * Handles PayPal webhook events for payment processing.
 * Processes PAYMENT.CAPTURE.COMPLETED (creates session pack) and
 * PAYMENT.CAPTURE.REFUNDED (triggers refund flow) events. Verifies
 * webhook signature before processing. Events are dispatched to
 * Inngest for async processing. The test bypass is available only on a
 * non-production deployment and requires the same shared key + headers as
 * Stripe (TEST_WEBHOOK_BYPASS, TEST_WEBHOOK_BYPASS_KEY, x-test-bypass,
 * x-test-bypass-key).
 */
export async function POST(req: NextRequest) {
  // Test bypass for CI/local integration tests. Same guards as Stripe: a
  // non-production deployment, the flag, and the shared key in both headers.
  if (
    hasValidTestWebhookBypassKey(req.headers.get("x-test-bypass-key")) &&
    req.headers.get("x-test-bypass") === "1"
  ) {
    try {
      const payload = await req.json();
      const eventType: string | undefined = payload?.event_type;

      if (eventType === "PAYMENT.CAPTURE.COMPLETED") {
        const captureId: string | undefined = payload?.data?.captureId || payload?.resource?.id;
        const orderId: string | undefined = payload?.data?.orderId;
        const packId: string | undefined = payload?.data?.packId;
        if (!captureId || !orderId || !packId) {
          return NextResponse.json({ error: "Missing fields in bypass payload" }, { status: 400 });
        }
        await inngest.send({
          id: `paypal-capture-completed-${captureId}`,
          name: "paypal/payment.capture.completed",
          data: { captureId, orderId, packId },
        });
        return NextResponse.json({ received: true, bypass: true });
      }

      if (eventType === "PAYMENT.CAPTURE.REFUNDED") {
        const captureId: string | undefined = payload?.data?.captureId;
        const refundId: string | undefined = payload?.data?.refundId || payload?.resource?.id;
        if (!refundId) {
          return NextResponse.json({ error: "Missing refund id in bypass payload" }, { status: 400 });
        }
        if (!captureId) {
          return NextResponse.json({ error: "Missing captureId in bypass payload" }, { status: 400 });
        }
        await inngest.send({
          id: `paypal-refund-${refundId}`,
          name: "paypal/payment.capture.refunded",
          data: { captureId, refundId },
        });
        return NextResponse.json({ received: true, bypass: true });
      }

      return NextResponse.json({ received: true, bypass: true, message: "Unhandled event type" });
    } catch (err) {
      await reportError({
        source: "webhooks/paypal",
        error: err,
        message: "Bypass processing error",
        level: "error",
      });
      return NextResponse.json({ error: "Bypass failed" }, { status: 500 });
    }
  }

  const body = await req.text();
  const headers: Record<string, string | string[] | undefined> = {};

  req.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  let eventLog: WebhookEventLog = null;

  try {
    const webhookId = getPayPalWebhookId();
    const isValid = await verifyPayPalWebhookSignature(body, headers, webhookId);

    if (!isValid) {
      await reportError({
        source: "webhooks/paypal",
        error: new Error("PayPal webhook signature verification failed"),
        message: "PayPal webhook signature verification failed",
        level: "error",
      });
      await sendOpsAlert({
        severity: "warning",
        event: "paypal.webhook.signature_invalid",
        message:
          "PayPal rejected a webhook signature; check PAYPAL_WEBHOOK_ID and the mode",
        source: "webhooks/paypal",
        // One alert per misconfiguration, not per forged request.
        dedupeKey: "paypal.webhook.signature_invalid",
      });
      return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(body);
    } catch (jsonError) {
      await reportError({
        source: "webhooks/paypal",
        error: jsonError,
        message: "Invalid JSON payload",
        level: "warn",
      });
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const envelopeResult = paypalWebhookEnvelopeSchema.safeParse(parsedJson);
    if (!envelopeResult.success) {
      await reportError({
        source: "webhooks/paypal",
        error: envelopeResult.error,
        message: "Invalid event envelope shape",
        level: "error",
      });
      return NextResponse.json({ error: "Invalid event" }, { status: 400 });
    }

    const parsedEvent = parsePayPalWebhookEvent(envelopeResult.data);

    if (!parsedEvent) {
      await reportError({
        source: "webhooks/paypal",
        error: new Error("Failed to parse PayPal webhook event"),
        message: "Failed to parse PayPal webhook event",
        level: "error",
      });
      return NextResponse.json({ error: "Invalid event" }, { status: 400 });
    }

    // Durable delivery log: a duplicate is acknowledged, not dispatched again.
    eventLog = await recordPayPalEvent(parsedEvent);
    // Only a processed delivery is a true duplicate. A received/dispatch_failed
    // row means the previous attempt did not complete; let the retry through.
    if (eventLog?.duplicate && eventLog.status === "processed") {
      return NextResponse.json({
        received: true,
        duplicate: true,
        eventId: parsedEvent.id,
      });
    }

    switch (parsedEvent.eventType) {
      case "PAYMENT.CAPTURE.COMPLETED": {
        const resourceResult = paymentResourceSchema.safeParse(parsedEvent.resource);
        if (!resourceResult.success) {
          await reportError({
            source: "webhooks/paypal",
            error: resourceResult.error,
            message: "Invalid resource shape in PAYMENT.CAPTURE.COMPLETED",
            level: "error",
          });
          return NextResponse.json({ error: "Invalid event resource" }, { status: 400 });
        }

        const { id: captureId, links } = resourceResult.data;
        const orderLink = links?.find((link) => link.rel === "up");

        if (!orderLink?.href) {
          await reportError({
            source: "webhooks/paypal",
            error: new Error("Missing order link in PayPal capture event"),
            message: "Missing order link in PayPal capture event",
            level: "error",
            context: { captureId, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Missing order link" },
            { status: 400 }
          );
        }

        const orderIdMatch = orderLink.href.match(/\/orders\/([^/]+)/);
        if (!orderIdMatch) {
          await reportError({
            source: "webhooks/paypal",
            error: new Error("Failed to extract order ID from PayPal order link"),
            message: "Failed to extract order ID from PayPal order link",
            level: "error",
            context: { orderLink: orderLink.href, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Invalid order link format" },
            { status: 400 }
          );
        }
        const paypalOrderId = orderIdMatch[1];

        let orderId: string | undefined;
        let packId: string | undefined;

        try {
          const paypalOrder = await getPayPalOrder(paypalOrderId);
          const purchaseUnits = paypalOrder.purchaseUnits;

          if (purchaseUnits && purchaseUnits.length > 0) {
            const customId = purchaseUnits[0].customId;
            if (typeof customId === "string") {
              try {
                const decoded = JSON.parse(customId);
                orderId = decoded.orderId;
                packId = decoded.packId;
              } catch {
                orderId = customId;
              }
            }
          }
        } catch (error) {
          await reportError({
            source: "webhooks/paypal",
            error,
            message: "Failed to fetch PayPal order",
            level: "error",
            context: { paypalOrderId, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Failed to fetch order details" },
            { status: 500 }
          );
        }

        if (!orderId || !packId) {
          await reportError({
            source: "webhooks/paypal",
            error: new Error("Missing order_id or pack_id in PayPal capture event"),
            message: "Missing order_id or pack_id in PayPal capture event",
            level: "error",
            context: { orderId, packId, captureId, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Missing order_id or pack_id" },
            { status: 400 }
          );
        }

        // The browser capture route re-checks the captured amount against the
        // order; the webhook path used to trust the signed event and fulfil
        // whatever amount arrived. Verify the same invariants here so a
        // partial capture or a stale event cannot mint a full pack.
        const captureAmount = resourceResult.data.amount?.value;
        const captureCurrency = resourceResult.data.amount?.currency_code;
        const captureStatus = resourceResult.data.status;

        if (captureStatus !== undefined && captureStatus !== "COMPLETED") {
          await reportError({
            source: "webhooks/paypal",
            error: new Error(`Capture in non-completed state: ${captureStatus}`),
            message: "Skipping fulfilment for a non-completed PayPal capture",
            level: "warn",
            context: { captureId, orderId, captureStatus, eventId: parsedEvent.id },
          });
          return NextResponse.json({ received: true, skipped: "capture_not_completed" });
        }

        if (captureAmount !== undefined) {
          let dbOrder: { totalAmount?: string; currency?: string } | null = null;
          try {
            dbOrder = await convexServerCall<{
              totalAmount?: string;
              currency?: string;
            } | null>("/orders/get-by-id-internal", { id: orderId });
          } catch (error) {
            await reportError({
              source: "webhooks/paypal",
              error,
              message: "Failed to load the order for capture verification",
              level: "error",
              context: { orderId, captureId, eventId: parsedEvent.id },
            });
            return NextResponse.json(
              { error: "Failed to verify capture amount" },
              { status: 500 }
            );
          }

          const expected = Number(dbOrder?.totalAmount);
          const actual = Number(captureAmount);
          const currencyMatches =
            !dbOrder?.currency ||
            !captureCurrency ||
            dbOrder.currency.toUpperCase() === captureCurrency.toUpperCase();

          if (
            !Number.isFinite(expected) ||
            !Number.isFinite(actual) ||
            Math.abs(expected - actual) > 0.001 ||
            !currencyMatches
          ) {
            // Money moved but the amount does not match what was sold: do not
            // create a pack silently. Flag the order and alert so an admin
            // reconciles (refund or manual fulfilment) instead.
            await convexServerCall("/orders/record-fulfilment-error", {
              id: orderId,
              code: "capture_amount_mismatch",
              message: `Captured ${captureAmount} ${captureCurrency ?? ""} for an order of ${dbOrder?.totalAmount ?? "unknown"} ${dbOrder?.currency ?? ""}`.trim(),
            }).catch(() => undefined);

            await reportError({
              source: "webhooks/paypal",
              error: new Error("PayPal capture amount/currency mismatch"),
              message: "Refusing to fulfil a PayPal capture that does not match the order",
              level: "error",
              context: {
                orderId,
                captureId,
                captureAmount,
                captureCurrency,
                orderTotal: dbOrder?.totalAmount,
                orderCurrency: dbOrder?.currency,
                eventId: parsedEvent.id,
              },
            });
            return NextResponse.json({ received: true, skipped: "amount_mismatch" });
          }
        }

        await inngest.send({
          // Same id as the capture route, so a webhook + return-path race
          // dedupes in Inngest instead of fulfilling twice.
          id: `paypal-capture-completed-${captureId}`,
          name: "paypal/payment.capture.completed",
          data: {
            captureId,
            orderId,
            packId,
          },
        });

        await markPayPalEvent(eventLog?.id, "processed");
        await reportInfo({
          source: "webhooks/paypal",
          message: `Sent PAYMENT.CAPTURE.COMPLETED event to Inngest for order ${orderId}`,
          context: { orderId, packId, captureId, eventId: parsedEvent.id },
        });
        return NextResponse.json({ received: true, eventId: parsedEvent.id });
      }

      case "PAYMENT.CAPTURE.REFUNDED": {
        const resourceResult = paymentResourceSchema.safeParse(parsedEvent.resource);
        if (!resourceResult.success) {
          await reportError({
            source: "webhooks/paypal",
            error: resourceResult.error,
            message: "Invalid resource shape in PAYMENT.CAPTURE.REFUNDED",
            level: "error",
          });
          return NextResponse.json({ error: "Invalid event resource" }, { status: 400 });
        }

        const { id: refundId, links, amount } = resourceResult.data;
        const captureLink = links?.find((link) => link.rel === "up");

        if (!captureLink?.href) {
          await reportError({
            source: "webhooks/paypal",
            error: new Error("Missing capture link in PayPal refund event"),
            message: "Missing capture link in PayPal refund event",
            level: "error",
            context: { refundId, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Missing capture link" },
            { status: 400 }
          );
        }

        const captureIdMatch = captureLink.href.match(/\/captures\/([^/]+)/);
        if (!captureIdMatch) {
          await reportError({
            source: "webhooks/paypal",
            error: new Error("Failed to extract capture ID from PayPal capture link"),
            message: "Failed to extract capture ID from PayPal capture link",
            level: "error",
            context: { captureLink: captureLink.href, eventId: parsedEvent.id },
          });
          return NextResponse.json(
            { error: "Invalid capture link format" },
            { status: 400 }
          );
        }
        const captureId = captureIdMatch[1];

        await inngest.send({
          id: `paypal-refund-${refundId}`,
          name: "paypal/payment.capture.refunded",
          data: {
            captureId,
            refundId,
            // Optional: older webhook deliveries (and the TEST_WEBHOOK_BYPASS
            // fixture) may omit it; the worker falls back to a full refund.
            refundAmount: amount?.value,
          },
        });

        await markPayPalEvent(eventLog?.id, "processed");
        await reportInfo({
          source: "webhooks/paypal",
          message: `Sent PAYMENT.CAPTURE.REFUNDED event to Inngest for capture ${captureId}`,
          context: { captureId, refundId, eventId: parsedEvent.id },
        });
        return NextResponse.json({ received: true, eventId: parsedEvent.id });
      }

      default:
        await reportInfo({
          source: "webhooks/paypal",
          message: `Unhandled PayPal event type: ${parsedEvent.eventType}`,
          context: { eventType: parsedEvent.eventType, eventId: parsedEvent.id },
        });
        return NextResponse.json({ received: true });
    }
  } catch (error) {
    await markPayPalEvent(
      eventLog?.id,
      "dispatch_failed",
      error instanceof Error ? error.message : String(error)
    );
    await reportError({
      source: "webhooks/paypal",
      error,
      message: "PayPal webhook processing error",
      level: "error",
    });
    return NextResponse.json(
      { error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}

export const runtime = "nodejs";
