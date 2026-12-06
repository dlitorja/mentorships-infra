import { NextResponse } from "next/server";
import {
  convexServerCall,
  resolveConvexBaseUrl,
} from "@/lib/convex-server-call";

/**
 * GET /api/health/email
 *
 * The access-review cron and other Convex-side senders read their own
 * environment, separate from the web app's Vercel vars. On 2026-12-06 the
 * production cron skipped for an hour with `email_not_configured` while the
 * web app was fully configured. This reports the Convex sender config (and the
 * web config for context), so the drift is visible instead of silent.
 *
 * Booleans only; never the values. Without the Convex HTTP key it reports
 * `configured:false` (200), so the endpoint stays optional.
 */
type ConvexEmailConfig = {
  resendConfigured: boolean;
  senderConfigured: boolean;
};

function webConfig(): ConvexEmailConfig {
  return {
    resendConfigured: Boolean(process.env.RESEND_API_KEY),
    // Match `resolveFrom("transactional")` in packages/emails exactly:
    // `EMAIL_FROM_TRANSACTIONAL ?? EMAIL_FROM`, then sendEmail's `!from` check.
    // `??` matters: an empty transactional value is selected and fails, so
    // `||` would report a configured sender that sending cannot use.
    senderConfigured: Boolean(
      process.env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM
    ),
  };
}

export async function GET(): Promise<NextResponse> {
  const web = webConfig();
  const timestamp = new Date().toISOString();

  if (!process.env.CONVEX_HTTP_KEY || !resolveConvexBaseUrl()) {
    return NextResponse.json({
      success: true,
      data: {
        status: "not_configured",
        configured: false,
        convex: null,
        web,
        timestamp,
      },
    });
  }

  try {
    const convex = await convexServerCall<ConvexEmailConfig>(
      "/health/email-config",
      {}
    );
    const missing: string[] = [];
    if (!convex.resendConfigured) missing.push("convex.RESEND_API_KEY");
    if (!convex.senderConfigured) {
      missing.push("convex.EMAIL_FROM_TRANSACTIONAL");
    }
    const healthy = missing.length === 0;

    return NextResponse.json(
      {
        success: healthy,
        data: {
          status: healthy ? "healthy" : "email_not_configured",
          configured: true,
          convex,
          web,
          ...(healthy ? {} : { error: "email_not_configured", missing }),
          timestamp,
        },
      },
      healthy ? undefined : { status: 503 }
    );
  } catch {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          configured: true,
          convex: null,
          web,
          error: "convex_unreachable",
          timestamp,
        },
      },
      { status: 503 }
    );
  }
}
