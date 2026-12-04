import { NextResponse } from "next/server";
import { createApiSuccess, createApiError } from "@/lib/api-error";

/**
 * GET /api/health
 * Basic health check endpoint
 * Returns overall system status without sensitive information
 */
export async function GET() {
  try {
    const status = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: process.env.npm_package_version || "1.0.0",
      environment: process.env.NODE_ENV,
      // Vercel's deployed commit; lets the staging workflow prove the alias is
      // serving the SHA it built instead of any healthy deployment.
      commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null,
      // Configuration presence only — never the values. `/api/health/redis`
      // probes reachability; this says whether the limiter/logger/alert
      // channel are wired at all.
      observability: {
        axiomConfigured: Boolean(
          process.env.AXIOM_TOKEN && process.env.AXIOM_DATASET
        ),
      },
      ratelimit: {
        configured: Boolean(
          process.env.UPSTASH_REDIS_REST_URL &&
            process.env.UPSTASH_REDIS_REST_TOKEN
        ),
      },
      alerts: {
        webhookConfigured: Boolean(process.env.ALERT_WEBHOOK_URL),
      },
    };

    return NextResponse.json(createApiSuccess(status, "System is healthy"));
  } catch {
    const { response: errorResponse } = createApiError("INTERNAL_ERROR", "Health check failed", 503);
    return NextResponse.json(errorResponse, { status: 503 });
  }
}

