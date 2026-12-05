import { NextResponse } from "next/server";

/**
 * GET /api/health/inngest
 *
 * Detects the fault that broke a live checkout: the Inngest Vercel integration
 * synced a Preview deployment into the Production environment because the
 * signing key is shared, so production fulfilment executed with Preview
 * (test) Stripe keys. The app URL recorded on the Production Inngest app is
 * the durable signal — it must point at the canonical production host.
 *
 * Requires `INNGEST_API_KEY` (org API key) and `INNGEST_APP_ID`; compares
 * `latestSync.url` with `INNGEST_SERVE_ORIGIN` (or `NEXT_PUBLIC_URL`). Returns
 * 503 on a host mismatch, an errored sync, or a missing app URL. Without the
 * API key it reports `configured: false` (200) so the endpoint is optional.
 *
 * Never returns the API key; the app URL is not a secret.
 */
const APP_ID = process.env.INNGEST_APP_ID || "mentorships-platform";
const API_BASE = "https://api.inngest.com/v2";

function hostOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

export async function GET(): Promise<NextResponse> {
  const apiKey = process.env.INNGEST_API_KEY;
  const expectedHost = hostOf(
    process.env.INNGEST_SERVE_ORIGIN ?? process.env.NEXT_PUBLIC_URL
  );

  if (!apiKey) {
    return NextResponse.json({
      success: true,
      data: {
        status: "not_configured",
        configured: false,
        expectedHost,
        timestamp: new Date().toISOString(),
      },
    });
  }

  try {
    const response = await fetch(
      `${API_BASE}/apps/${encodeURIComponent(APP_ID)}`,
      {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }
    );

    if (!response.ok) {
      return NextResponse.json(
        {
          success: false,
          data: {
            status: "unhealthy",
            configured: true,
            expectedHost,
            error: `http_${response.status}`,
            timestamp: new Date().toISOString(),
          },
        },
        { status: 503 }
      );
    }

    const body = (await response.json().catch(() => null)) as {
      data?: {
        latestSync?: { url?: string | null; status?: string | null };
      };
    } | null;
    const appUrl = body?.data?.latestSync?.url ?? null;
    const syncStatus = body?.data?.latestSync?.status ?? null;
    const actualHost = hostOf(appUrl);

    if (!actualHost) {
      return NextResponse.json(
        {
          success: false,
          data: {
            status: "unhealthy",
            configured: true,
            expectedHost,
            actualHost: null,
            syncStatus,
            error: "app_url_missing",
            timestamp: new Date().toISOString(),
          },
        },
        { status: 503 }
      );
    }

    const failure =
      actualHost !== expectedHost
        ? "host_mismatch"
        : syncStatus === "error"
          ? "sync_error"
          : null;
    const healthy = failure === null;

    return NextResponse.json(
      {
        success: healthy,
        data: {
          status: healthy ? "healthy" : "unhealthy",
          configured: true,
          expectedHost,
          actualHost,
          syncStatus,
          ...(healthy ? {} : { error: failure }),
          timestamp: new Date().toISOString(),
        },
      },
      healthy ? undefined : { status: 503 }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          configured: true,
          expectedHost,
          error:
            error instanceof Error && error.name === "TimeoutError"
              ? "timeout"
              : "request_failed",
          timestamp: new Date().toISOString(),
        },
      },
      { status: 503 }
    );
  }
}
