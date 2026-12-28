import { NextResponse } from "next/server";

const RATE_LIMITED_CODE = "RATE_LIMITED";
const DEFAULT_RETRY_AFTER_SECONDS = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts a retry delay (seconds) from either:
 *   - a structured ConvexError data payload `{ code: "RATE_LIMITED", retryAfter }`
 *   - a ConvexServerCallError carrying HTTP 429 (duck-typed to avoid coupling
 *     to the helper class/module mock shape)
 */
export function getRateLimitRetryAfterSeconds(error: unknown): number | null {
  if (isRecord(error) && error.status === 429) {
    const retryAfter = error.retryAfter;
    const seconds =
      typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter
        : DEFAULT_RETRY_AFTER_SECONDS;
    return Math.max(1, Math.ceil(seconds));
  }

  if (isRecord(error) && isRecord(error.data) && error.data.code === RATE_LIMITED_CODE) {
    const retryAfter = error.data.retryAfter;
    const seconds =
      typeof retryAfter === "number" && Number.isFinite(retryAfter)
        ? retryAfter
        : DEFAULT_RETRY_AFTER_SECONDS;
    return Math.max(1, Math.ceil(seconds));
  }
  return null;
}

/**
 * Maps rate-limit failures to HTTP 429 + numeric Retry-After. Emits only safe
 * aggregate labels (route/status/retryAfter); never keys, emails, or IPs.
 */
export function rateLimitHttpResponse(
  error: unknown,
  options: {
    route: string;
    message?: string;
    details?: Record<string, unknown>;
  },
): NextResponse | null {
  const retryAfter = getRateLimitRetryAfterSeconds(error);
  if (retryAfter === null) return null;
  const seconds = Math.max(1, Math.ceil(retryAfter));
  console.warn(
    JSON.stringify({
      event: "rate_limit_http",
      metric: "convex_rate_limiter_pilot",
      route: options.route,
      status: 429,
      retryAfterSeconds: seconds,
    }),
  );
  return NextResponse.json(
    {
      ...(options.details ?? {}),
      error: options.message ?? "Too Many Requests",
      code: RATE_LIMITED_CODE,
      retryAfter: seconds,
    },
    {
      status: 429,
      headers: { "Retry-After": String(seconds) },
    },
  );
}
