import { NextResponse } from "next/server";
import { createApiSuccess } from "@/lib/api-error";

/**
 * GET /api/health/paypal
 *
 * Performs a real OAuth token request AND verifies that `PAYPAL_WEBHOOK_ID`
 * exists in the environment selected by `PAYPAL_MODE`.
 *
 * The previous implementation only called `getPayPalClient()` and reported
 * "healthy" with responseTime 0ms, so it said healthy while checkout was
 * failing with `invalid_client` at the token step.
 *
 * The webhook check was added after a real incident: the stored id was a
 * sandbox id while `PAYPAL_MODE=live`, so every live webhook failed signature
 * verification and health still reported healthy. A webhook id only resolves
 * against the API for the mode that owns it; PayPal returns 404 for an id from
 * the other mode.
 *
 * The webhook URL is NOT compared to this deployment: the Live webhook
 * intentionally targets the Cloudflare Worker, not this origin.
 *
 * Never returns the client id/secret or the full webhook id. On failure it
 * returns the provider's error code and debug id (both safe) so an operator
 * does not have to dig through deployment logs.
 */

function maskId(id: string): string {
  if (id.length <= 8) return "…";
  return `${id.slice(0, 4)}…${id.slice(-4)}`;
}

function unhealthy(data: Record<string, unknown>, status = 503): NextResponse {
  return NextResponse.json(
    {
      success: false,
      data: {
        status: "unhealthy",
        timestamp: new Date().toISOString(),
        ...data,
      },
    },
    { status }
  );
}

export async function GET(): Promise<NextResponse> {
  const mode = (process.env.PAYPAL_MODE ?? "sandbox").toLowerCase();
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;
  // Prefer the id for the configured mode; the single var is a fallback.
  const webhookId =
    mode === "live"
      ? process.env.PAYPAL_WEBHOOK_ID_LIVE || process.env.PAYPAL_WEBHOOK_ID
      : process.env.PAYPAL_WEBHOOK_ID_SANDBOX || process.env.PAYPAL_WEBHOOK_ID;

  // Checkout's client rejects anything other than sandbox/live; a typo such
  // as `production` must not report healthy here.
  if (mode !== "sandbox" && mode !== "live") {
    return unhealthy({
      paypal: {
        connected: false,
        mode,
        error: "invalid_mode",
      },
    });
  }

  if (!clientId || !clientSecret) {
    return unhealthy({
      paypal: {
        connected: false,
        mode,
        error: "configuration_missing",
      },
    });
  }

  const baseUrl =
    mode === "live"
      ? "https://api-m.paypal.com"
      : "https://api-m.sandbox.paypal.com";

  const startedAt = Date.now();

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(5_000),
    });
  } catch (error) {
    const responseTime = Date.now() - startedAt;
    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: false,
        mode,
        responseTime,
        error:
          error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "network_error",
      },
    });
  }

  const responseTime = Date.now() - startedAt;

  if (!tokenResponse.ok) {
    const body = (await tokenResponse.json().catch(() => ({}))) as {
      error?: string;
      error_description?: string;
      debug_id?: string;
    };

    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: false,
        mode,
        responseTime,
        httpStatus: tokenResponse.status,
        error: body.error ?? `http_${tokenResponse.status}`,
        debugId: body.debug_id ?? null,
      },
    });
  }

  const tokenBody = (await tokenResponse.json().catch(() => ({}))) as {
    access_token?: string;
  };
  const accessToken = tokenBody.access_token;

  if (!accessToken) {
    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: false,
        mode,
        responseTime,
        tokenObtained: false,
        error: "token_missing",
      },
    });
  }

  // A missing id means every webhook delivery to the platform route will be
  // rejected by `getPayPalWebhookId()`. Report it rather than claiming healthy.
  if (!webhookId) {
    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: true,
        mode,
        responseTime,
        tokenObtained: true,
        webhook: { configured: false },
        error: "webhook_missing",
      },
    });
  }

  let webhookResponse: Response;
  try {
    webhookResponse = await fetch(
      `${baseUrl}/v1/notifications/webhooks/${encodeURIComponent(webhookId)}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      }
    );
  } catch (error) {
    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: true,
        mode,
        responseTime,
        tokenObtained: true,
        webhook: {
          configured: true,
          verified: false,
          id: maskId(webhookId),
          reason:
            error instanceof Error && error.name === "TimeoutError"
              ? "timeout"
              : "unreachable",
        },
        error: "webhook_not_verified",
      },
    });
  }

  const webhookBody = (await webhookResponse.json().catch(() => ({}))) as {
    id?: string;
    url?: string;
    event_types?: unknown[];
  };

  if (!webhookResponse.ok) {
    // 404 is the important one: the id exists in the OTHER mode (or nowhere).
    return unhealthy({
      responseTime: `${responseTime}ms`,
      paypal: {
        connected: true,
        mode,
        responseTime,
        tokenObtained: true,
        webhook: {
          configured: true,
          verified: false,
          id: maskId(webhookId),
          reason:
            webhookResponse.status === 404
              ? "not_found_in_mode"
              : `http_${webhookResponse.status}`,
        },
        error: "webhook_not_verified",
      },
    });
  }

  return NextResponse.json(
    createApiSuccess(
      {
        status: "healthy",
        timestamp: new Date().toISOString(),
        responseTime: `${responseTime}ms`,
        paypal: {
          connected: true,
          mode,
          responseTime,
          tokenObtained: true,
          webhook: {
            configured: true,
            verified: true,
            id: maskId(webhookBody.id ?? webhookId),
            url: webhookBody.url ?? null,
            eventTypes: Array.isArray(webhookBody.event_types)
              ? webhookBody.event_types.length
              : null,
          },
        },
      },
      "PayPal authentication and webhook verification succeeded"
    )
  );
}
