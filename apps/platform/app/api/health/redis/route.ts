import { NextResponse } from "next/server";
import { createApiSuccess } from "@/lib/api-error";

/**
 * GET /api/health/redis
 *
 * Probes the Upstash REST endpoint when `UPSTASH_REDIS_REST_URL`/`_TOKEN`
 * are configured. Rate limiting fails open by design (D-4), so an unreachable
 * Redis does not page anyone by itself; this endpoint is what monitoring and
 * the acceptance check use to notice the degraded limiter.
 *
 * 503 only when configured-but-unreachable. An unconfigured deployment is
 * reported honestly (200, `configured: false`) because Redis is optional in
 * development and the Cloudflare edge limits are the production backstop.
 *
 * Never returns the URL, token, or provider body.
 */

const PING_TIMEOUT_MS = 3000;

export async function GET(): Promise<NextResponse> {
  const url = process.env.UPSTASH_REDIS_REST_URL?.replace(/\/+$/, "");
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!url || !token) {
    return NextResponse.json(
      createApiSuccess(
        {
          status: "not_configured",
          configured: false,
          reachable: false,
          latencyMs: null,
          timestamp: new Date().toISOString(),
        },
        "Redis is not configured"
      )
    );
  }

  const startedAt = Date.now();
  try {
    const response = await fetch(`${url}/ping`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(PING_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - startedAt;
    const body = await response.text().catch(() => "");

    if (!response.ok || !/pong/i.test(body)) {
      return NextResponse.json(
        {
          success: false,
          data: {
            status: "unhealthy",
            configured: true,
            reachable: false,
            latencyMs,
            error: response.ok ? "unexpected_response" : `http_${response.status}`,
            timestamp: new Date().toISOString(),
          },
        },
        { status: 503 }
      );
    }

    return NextResponse.json(
      createApiSuccess(
        {
          status: "healthy",
          configured: true,
          reachable: true,
          latencyMs,
          timestamp: new Date().toISOString(),
        },
        "Redis is reachable"
      )
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          configured: true,
          reachable: false,
          latencyMs: Date.now() - startedAt,
          // AbortError/timeout is safe to expose; never the URL or token.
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
