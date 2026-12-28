import { NextResponse } from "next/server";

const RATE_LIMITED_CODE = "RATE_LIMITED";
const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Extracts a retry delay (seconds) from either:
 *   - a structured ConvexError data payload `{ code: "RATE_LIMITED", retryAfter }`
 *   - a ConvexServerCallError carrying HTTP 429 (duck-typed to avoid coupling
 *     to the helper class/module mock shape)
 */
export function getRateLimitRetryAfterSeconds(error: unknown): number | null {
  if (typeof error === "object" && error !== null && "status" in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 429) {
      const retryAfter = (error as { retryAfter?: unknown }).retryAfter;
      const seconds =
        typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : DEFAULT_RETRY_AFTER_SECONDS;
      return Math.max(1, Math.ceil(seconds));
    }
  }

  if (typeof error === "object" && error !== null && "data" in error) {
    const data = (error as { data?: unknown }).data;
    if (
      typeof data === "object" &&
      data !== null &&
      (data as { code?: unknown }).code === RATE_LIMITED_CODE
    ) {
      const retryAfter = (data as { retryAfter?: unknown }).retryAfter;
      const seconds =
        typeof retryAfter === "number" && Number.isFinite(retryAfter)
          ? retryAfter
          : DEFAULT_RETRY_AFTER_SECONDS;
      return Math.max(1, Math.ceil(seconds));
    }
  }
  return null;
}

/**
 * Maps rate-limit failures to HTTP 429 + numeric Retry-After. Emits only safe
 * aggregate labels (route/status/retryAfter); never keys, emails, or IPs.
 */
export function rateLimitHttpResponse(
  error: unknown,
  options: { route: string; message?: string },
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
