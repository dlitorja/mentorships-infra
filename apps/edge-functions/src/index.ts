import type { Env } from "./lib/env";
import { handleCorsPreflight, withCors } from "./lib/cors";
import {
  beginRequestCapture,
  extractSafeEventId,
  finishRequestCapture,
  isRetryableHttpStatus,
  type PendingRequestCapture,
} from "./lib/paid/captures";
import { runScheduledReconciliation } from "./lib/paid/reconciliation";
import { enqueueWebhookRetry, handleWebhookRetryBatch } from "./lib/paid/webhook-queues";
import { handleHealth } from "./routes/health";
import { handleCacheInvalidation } from "./routes/internal";
import { handleShareRevoke } from "./routes/revoke";
import { handleDailyWebhook } from "./routes/webhooks/daily";
import { handlePayPalWebhook } from "./routes/webhooks/paypal";
import { handleStripeWebhook } from "./routes/webhooks/stripe";
import { handleSharedDownload } from "./routes/shared";

/**
 * Runs prep-only capture/queue hooks after the real response is built.
 * Default-off and fail-safe: any error is swallowed and the response is never
 * changed. Only bounded metadata is persisted; raw payloads never leave the
 * request handler.
 */
async function runResponsePrepHooks(
  env: Env,
  pending: PendingRequestCapture | null,
  response: Response
): Promise<void> {
  if (!pending || (!pending.captureEnabled && !pending.queueEnabled)) return;
  try {
    const eventId = await extractSafeEventId(response);
    if (pending.captureEnabled) {
      await finishRequestCapture(env, pending, response, eventId);
    }
    if (
      pending.queueEnabled &&
      pending.webhook &&
      pending.queueEligible &&
      isRetryableHttpStatus(response.status)
    ) {
      await enqueueWebhookRetry(
        env,
        {
          provider: pending.provider,
          route: pending.route,
          eventId,
          bodySha256: pending.bodySha256,
          status: response.status,
          failureCode: `http_${response.status}`,
        },
        { now: pending.startedAt }
      );
    }
  } catch {
    // Prep hooks must never affect webhook/share responses.
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<Response> {
    const corsPreflight = handleCorsPreflight(request, env);
    if (corsPreflight) return corsPreflight;

    const pendingCapture = await beginRequestCapture(env, request);
    const url = new URL(request.url);
    const path = url.pathname;

    let response: Response;

    try {
      if (path === "/health" || path === "/health/") {
        response = await handleHealth(request, env);
      } else if (path === "/webhooks/stripe" && request.method === "POST") {
        response = await handleStripeWebhook(request, env);
      } else if (path === "/webhooks/paypal" && request.method === "POST") {
        response = await handlePayPalWebhook(request, env);
      } else if (path === "/webhooks/paypal/sandbox" && request.method === "POST") {
        response = await handlePayPalWebhook(request, env, { mode: "sandbox" });
      } else if (path === "/webhooks/daily" && request.method === "POST") {
        response = await handleDailyWebhook(request, env);
      } else {
        const sharedMatch = path.match(/^\/shared\/([^/]+)\/?$/);
        if (sharedMatch && sharedMatch[1] && request.method === "POST") {
          response = await handleSharedDownload(request, env, sharedMatch[1]);
        } else if (path === "/internal/cache/invalidate" && request.method === "POST") {
          response = await handleCacheInvalidation(request, env);
        } else {
          const revokeMatch = path.match(/^\/internal\/shares\/([^/]+)\/revoke\/?$/);
          if (revokeMatch && revokeMatch[1] && request.method === "POST") {
            response = await handleShareRevoke(request, env, revokeMatch[1]);
          } else {
            response = new Response("Not found", { status: 404 });
          }
        }
      }
    } catch (error) {
      console.error("Edge function error:", error);
      response = new Response(
        JSON.stringify({ error: "Internal server error" }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    const finalResponse = withCors(response, request, env);
    await runResponsePrepHooks(env, pendingCapture, finalResponse);
    return finalResponse;
  },

  /**
   * Cloudflare Queues consumer scaffold. Default-off: with queues disabled or
   * no approved replay adapter, every message is acknowledged without replay.
   */
  async queue(
    batch: MessageBatch,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    try {
      await handleWebhookRetryBatch(batch, env);
    } catch {
      // Fail safe: do not throw a retry storm from the prep consumer.
      for (const message of batch.messages) message.ack();
    }
  },

  /**
   * Cloudflare Cron trigger scaffold for capture retention/reconciliation.
   * Default-off and fail-safe; never throws or calls D1 when disabled.
   */
  async scheduled(
    controller: ScheduledController,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    try {
      const result = await runScheduledReconciliation(env, controller);
      if (result.reason === "d1_error") {
        console.error("workers-paid reconciliation failed", {
          reason: result.reason,
        });
      }
    } catch {
      // Cron prep handler must never crash the Worker.
    }
  },
};
