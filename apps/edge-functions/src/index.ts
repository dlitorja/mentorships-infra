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
import {
  enqueueWebhookRetry,
  handleWebhookRetryBatch,
  RETRY_CLAIM_LEASE_SECONDS,
} from "./lib/paid/webhook-queues";
import { handleHealth } from "./routes/health";
import { handleCacheInvalidation } from "./routes/internal";
import { handleShareRevoke } from "./routes/revoke";
import { handleDailyWebhook } from "./routes/webhooks/daily";
import { handlePayPalWebhook } from "./routes/webhooks/paypal";
import { handleStripeWebhook } from "./routes/webhooks/stripe";
import { handleSharedDownload } from "./routes/shared";

type RequestPrepState = {
  signatureVerificationFailed: boolean;
};

/**
 * Runs prep-only capture/queue hooks after the real response is built.
 * Default-off and fail-safe: any error is swallowed and the response is never
 * changed. Only bounded metadata is persisted; raw payloads never leave the
 * request handler.
 */
async function runResponsePrepHooks(
  env: Env,
  pendingCapture: Promise<PendingRequestCapture | null>,
  response: Response,
  prepState: RequestPrepState
): Promise<void> {
  try {
    const pending = await pendingCapture;
    if (!pending || (!pending.captureEnabled && !pending.queueEnabled)) return;
    const eventId = await extractSafeEventId(response);
    if (pending.captureEnabled) {
      await finishRequestCapture(env, pending, response, eventId);
    }
    if (
      pending.queueEnabled &&
      pending.webhook &&
      pending.queueEligible &&
      !prepState.signatureVerificationFailed &&
      isRetryableHttpStatus(response.status)
    ) {
      await enqueueWebhookRetry(env, {
        provider: pending.provider,
        route: pending.route,
        eventId,
        bodySha256: pending.bodySha256,
        status: response.status,
        failureCode: `http_${response.status}`,
        // Preserve when the request started, but let the retry producer read
        // the current clock for its claim/lease timestamps so a slow handler
        // cannot enqueue already-expired claims.
        firstFailedAt: pending.startedAt,
      });
    }
  } catch {
    // Prep hooks must never affect webhook/share responses.
  }
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const corsPreflight = handleCorsPreflight(request, env);
    if (corsPreflight) return corsPreflight;

    // Start the bounded body-hash clone synchronously before the handler can
    // consume the request, then defer all prep work off the response path.
    const pendingCapture = beginRequestCapture(env, request, Date.now());
    const prepState: RequestPrepState = { signatureVerificationFailed: false };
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
        response = await handleDailyWebhook(request, env, {
          onSignatureVerificationFailed: (): void => {
            prepState.signatureVerificationFailed = true;
          },
        });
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
    const prepHooks = runResponsePrepHooks(
      env,
      pendingCapture,
      finalResponse,
      prepState
    );
    try {
      ctx.waitUntil(prepHooks);
    } catch {
      // If waitUntil is unavailable, prep hooks still run fail-safe.
    }
    return finalResponse;
  },

  /**
   * Cloudflare Queues consumer scaffold. Default-off. With queues enabled but
   * no approved replay adapter/state store, valid retries are left for
   * redelivery rather than acknowledged and dropped.
   */
  async queue(
    batch: MessageBatch,
    env: Env,
    _ctx: ExecutionContext
  ): Promise<void> {
    try {
      await handleWebhookRetryBatch(batch, env);
    } catch {
      // Unexpected failure must not silently ack valid deliveries.
      for (const message of batch.messages) {
        message.retry({ delaySeconds: RETRY_CLAIM_LEASE_SECONDS });
      }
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
