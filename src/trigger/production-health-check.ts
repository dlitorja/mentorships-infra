import { logger, schedules } from "@trigger.dev/sdk";

const PRODUCTION_HEALTH_URL =
  "https://dev.mentorships.huckleberry.art/api/health";

type HealthPayload = {
  status?: string;
  environment?: string;
  commit?: string | null;
};

type HealthResponseBody = HealthPayload & {
  data?: HealthPayload;
};

function unwrapHealthBody(body: unknown): HealthPayload | null {
  if (!body || typeof body !== "object") return null;
  const candidate = body as HealthResponseBody;
  return candidate.data && typeof candidate.data === "object"
    ? candidate.data
    : candidate;
}

/**
 * A production health response is healthy only when the request succeeded and
 * the payload reports `status: "healthy"`. The platform's `/api/health` wraps
 * that status in `data`; accepting a top-level `status` keeps this tolerant of
 * a direct payload without weakening the check.
 */
export function isHealthyResponse(statusCode: number, body: unknown): boolean {
  if (statusCode < 200 || statusCode >= 300) return false;
  return unwrapHealthBody(body)?.status === "healthy";
}

export const productionHealthCheck = schedules.task({
  id: "production-health-check",
  cron: "*/15 * * * *",
  maxDuration: 60,
  retry: { maxAttempts: 2 },
  run: async () => {
    const startedAt = Date.now();
    const response = await fetch(PRODUCTION_HEALTH_URL, {
      headers: {
        accept: "application/json",
        "cache-control": "no-store",
      },
      signal: AbortSignal.timeout(20_000),
    });

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // A non-JSON response is unhealthy; the status check below reports it.
    }

    const elapsedMs = Date.now() - startedAt;
    const health = unwrapHealthBody(body);

    if (!isHealthyResponse(response.status, body)) {
      logger.error("Production health check failed", {
        httpStatus: response.status,
        status: health?.status ?? null,
        responseTimeMs: elapsedMs,
      });
      throw new Error(
        `Production health check failed: HTTP ${response.status}, status=${health?.status ?? "unknown"}`,
      );
    }

    logger.info("Production health check passed", {
      httpStatus: response.status,
      status: health?.status,
      environment: health?.environment ?? null,
      commit: health?.commit ?? null,
      responseTimeMs: elapsedMs,
    });

    return {
      healthy: true,
      httpStatus: response.status,
      status: health?.status,
      environment: health?.environment ?? null,
      commit: health?.commit ?? null,
      responseTimeMs: elapsedMs,
    };
  },
});
