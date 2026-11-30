import { NextResponse } from "next/server";
import { createApiSuccess, createApiError, externalServiceError } from "@/lib/api-error";
import { stripe } from "@/lib/stripe";

/**
 * GET /api/health/stripe
 * Stripe service health check
 * Verifies Stripe API connectivity and configuration
 */
export async function GET() {
  try {
    if (!process.env.STRIPE_SECRET_KEY) {
      const { response: errorResponse } = createApiError(
        "EXTERNAL_SERVICE_ERROR",
        "Stripe configuration missing",
        503
      );
      return NextResponse.json(errorResponse, { status: 503 });
    }

    const startTime = Date.now();

    // Test Stripe API with a simple account retrieval
    await stripe.accounts.list({ limit: 1 });

    const responseTime = Date.now() - startTime;

    // Which mode this deployment talks to. `sk_live_` is the only reliable
    // signal available without exposing the key.
    const secret = process.env.STRIPE_SECRET_KEY ?? "";
    const mode = secret.startsWith("sk_live_")
      ? "live"
      : secret.startsWith("sk_test_")
        ? "test"
        : "unknown";

    // Webhook registration is the piece that was unverified in the Nov 29
    // audit ("no endpoints in the Kajabi account"). Report *whether* an
    // endpoint for this app exists, never its URL/secret. A restricted key
    // without webhook read access must not fail the health check.
    // This deployment's expected webhook URL. `VERCEL_URL` is the
    // deployment-specific host, so it only counts as a fallback; production
    // should set NEXT_PUBLIC_URL to the stable domain.
    const baseUrl = (
      process.env.NEXT_PUBLIC_URL ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "")
    ).replace(/\/+$/, "");
    const expectedWebhookUrl = baseUrl
      ? `${baseUrl}/api/webhooks/stripe`
      : null;

    let webhooks: {
      endpointCount: number;
      /** Any endpoint with the platform's webhook path (another host may match). */
      matchingPlatformPath: boolean;
      /** An endpoint that targets THIS deployment's host. */
      matchingThisDeployment: boolean;
      baseUrlConfigured: boolean;
      livemode: boolean | null;
    } | null = null;
    try {
      const endpoints = await stripe.webhookEndpoints.list({ limit: 100 });
      const normalize = (url: string) => url.replace(/\/+$/, "");
      const matchingPath = endpoints.data.filter((endpoint) =>
        endpoint.url.includes("/api/webhooks/stripe")
      );
      const matchingExact = expectedWebhookUrl
        ? endpoints.data.filter(
            (endpoint) => normalize(endpoint.url) === normalize(expectedWebhookUrl)
          )
        : [];
      webhooks = {
        endpointCount: endpoints.data.length,
        matchingPlatformPath: matchingPath.length > 0,
        matchingThisDeployment: matchingExact.length > 0,
        baseUrlConfigured: Boolean(expectedWebhookUrl),
        livemode:
          matchingExact[0]?.livemode ??
          matchingPath[0]?.livemode ??
          endpoints.data[0]?.livemode ??
          null,
      };
    } catch {
      // Leave null: "unknown", not "missing".
    }

    const status = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      responseTime: `${responseTime}ms`,
      stripe: {
        connected: true,
        responseTime,
        mode,
        webhookSecretConfigured: Boolean(process.env.STRIPE_WEBHOOK_SECRET),
        webhooks,
      },
    };

    return NextResponse.json(createApiSuccess(status, "Stripe service is healthy"));
  } catch {
    const { response: errorResponse } = externalServiceError(
      "Stripe", 
      "API connection failed"
    );
    return NextResponse.json(errorResponse, { status: 503 });
  }
}