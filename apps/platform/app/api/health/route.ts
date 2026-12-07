import { NextResponse } from "next/server";
import { createApiSuccess, createApiError } from "@/lib/api-error";

/**
 * The Vercel environment this deployment belongs to.
 *
 * `NODE_ENV` is `"production"` for every Vercel deployment, staging included,
 * so it cannot distinguish environments. `VERCEL_ENV` is only ever
 * `production`, `preview`, or `development`; a custom environment's name
 * (`staging`) is in `VERCEL_TARGET_ENV`. Prefer the target env and fall back to
 * `VERCEL_ENV`, then `NODE_ENV` for local runs.
 */
function getDeploymentEnvironment(): string {
  return (
    process.env.VERCEL_TARGET_ENV ??
    process.env.VERCEL_ENV ??
    process.env.NODE_ENV ??
    "unknown"
  );
}

/**
 * Convex deployment slug from a deployment URL, e.g. `fine-bulldog-260` for
 * production and `hardy-alligator-227` for staging.
 *
 * Returns only the slug, never the URL. Returns null when the URL is missing or
 * malformed.
 */
function getConvexDeploymentName(
  convexUrl: string | undefined
): string | null {
  if (!convexUrl) return null;
  try {
    const { hostname } = new URL(convexUrl);
    return hostname.split(".")[0] || null;
  } catch {
    return null;
  }
}

/**
 * GET /api/health
 * Basic health check endpoint
 * Returns overall system status without sensitive information
 */
export async function GET() {
  try {
    // Mirror the two server paths, which do not read the same variable:
    // `lib/convex-server-call.ts` prefers CONVEX_URL and falls back to
    // NEXT_PUBLIC_CONVEX_URL, while `lib/convex.ts` (getConvexClient) reads
    // only NEXT_PUBLIC_CONVEX_URL (inlined into the client bundle too).
    const serverConvexDeployment = getConvexDeploymentName(
      process.env.CONVEX_URL ?? process.env.NEXT_PUBLIC_CONVEX_URL
    );
    const clientConvexDeployment = getConvexDeploymentName(
      process.env.NEXT_PUBLIC_CONVEX_URL
    );

    const status = {
      status: "healthy",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: process.env.npm_package_version || "1.0.0",
      environment: getDeploymentEnvironment(),
      // Server-side Convex deployment identity, so staging and production are
      // distinguishable even when both report `environment: "production"`.
      convexDeployment: serverConvexDeployment,
      // Client-bundle Convex deployment identity (NEXT_PUBLIC_CONVEX_URL).
      convexClientDeployment: clientConvexDeployment,
      // Surfaces the two server paths disagreeing instead of hiding it. Only
      // meaningful when both slugs are known; an unset URL is reported as null
      // above rather than as a mismatch.
      convexDeploymentMismatch:
        serverConvexDeployment !== null &&
        clientConvexDeployment !== null &&
        serverConvexDeployment !== clientConvexDeployment,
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

