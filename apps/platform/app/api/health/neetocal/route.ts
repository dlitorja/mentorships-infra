import { NextResponse } from "next/server";
import { convexServerCall } from "@/lib/convex-server-call";
import { hasNeetoCalWebhookConfig } from "@/lib/neetocal/config";
import { isNeetoCalWebhookEnabled } from "@/lib/neetocal/flags";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health/neetocal
 *
 * Public, unauthenticated liveness only. Configuration presence, ledger
 * timestamps, quarantine counts, and provider details are deliberately not
 * exposed here; operators use logs or an authenticated admin surface for
 * that. Never returns the API key, webhook secret, or raw payload.
 */
export async function GET(): Promise<NextResponse> {
  const enabled = await isNeetoCalWebhookEnabled();
  if (!enabled) {
    return NextResponse.json({
      success: true,
      data: { status: "disabled", timestamp: new Date().toISOString() },
    });
  }

  if (!hasNeetoCalWebhookConfig()) {
    return NextResponse.json(
      {
        success: false,
        data: { status: "unhealthy", timestamp: new Date().toISOString() },
      },
      { status: 503 }
    );
  }

  try {
    await convexServerCall("/neetocal/webhook-events/health", {});
    return NextResponse.json({
      success: true,
      data: { status: "healthy", timestamp: new Date().toISOString() },
    });
  } catch (error) {
    console.error("[neetocal] health check failed:", error);
    return NextResponse.json(
      {
        success: false,
        data: { status: "unhealthy", timestamp: new Date().toISOString() },
      },
      { status: 503 }
    );
  }
}
