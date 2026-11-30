import { NextResponse } from "next/server";
import { createApiSuccess } from "@/lib/api-error";

/**
 * GET /api/health/paypal
 *
 * Performs a real OAuth token request. The previous implementation only called
 * `getPayPalClient()` and reported "healthy" with responseTime 0ms, so it said
 * healthy while checkout was failing with `invalid_client` at the token step.
 *
 * Never returns the client id/secret; on failure it returns the provider's
 * error code and debug id (both safe) so an operator does not have to dig
 * through deployment logs.
 */
export async function GET(): Promise<NextResponse> {
  const mode = (process.env.PAYPAL_MODE ?? "sandbox").toLowerCase();
  const clientId = process.env.PAYPAL_CLIENT_ID;
  const clientSecret = process.env.PAYPAL_CLIENT_SECRET;

  // Checkout's client rejects anything other than sandbox/live; a typo such
  // as `production` must not report healthy here.
  if (mode !== "sandbox" && mode !== "live") {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          timestamp: new Date().toISOString(),
          paypal: {
            connected: false,
            mode,
            error: "invalid_mode",
          },
        },
      },
      { status: 503 }
    );
  }

  if (!clientId || !clientSecret) {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          timestamp: new Date().toISOString(),
          paypal: {
            connected: false,
            mode,
            error: "configuration_missing",
          },
        },
      },
      { status: 503 }
    );
  }

  const baseUrl =
    mode === "live"
      ? "https://api-m.paypal.com"
      : "https://api-m.sandbox.paypal.com";

  const startedAt = Date.now();

  try {
    const response = await fetch(`${baseUrl}/v1/oauth2/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: AbortSignal.timeout(5_000),
    });

    const responseTime = Date.now() - startedAt;

    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        error_description?: string;
        debug_id?: string;
      };

      return NextResponse.json(
        {
          success: false,
          data: {
            status: "unhealthy",
            timestamp: new Date().toISOString(),
            responseTime: `${responseTime}ms`,
            paypal: {
              connected: false,
              mode,
              responseTime,
              httpStatus: response.status,
              error: body.error ?? `http_${response.status}`,
              debugId: body.debug_id ?? null,
            },
          },
        },
        { status: 503 }
      );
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
          },
        },
        "PayPal authentication succeeded"
      )
    );
  } catch (error) {
    const responseTime = Date.now() - startedAt;
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          timestamp: new Date().toISOString(),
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
        },
      },
      { status: 503 }
    );
  }
}
