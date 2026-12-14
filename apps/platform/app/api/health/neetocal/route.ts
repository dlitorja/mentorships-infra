import { NextResponse } from "next/server";
import { convexServerCall } from "@/lib/convex-server-call";
import {
  hasNeetoCalApiConfig,
  hasNeetoCalWebhookConfig,
} from "@/lib/neetocal/config";
import { isNeetoCalWebhookEnabled } from "@/lib/neetocal/flags";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/health/neetocal
 *
 * Reports configuration *presence* and ledger health. Never returns the API
 * key, webhook secret, or raw payload.
 */
export async function GET(): Promise<NextResponse> {
  const enabled = await isNeetoCalWebhookEnabled();
  const configured = {
    api: hasNeetoCalApiConfig(),
    webhook: hasNeetoCalWebhookConfig(),
    template: Boolean(process.env.NEETOCAL_TEMPLATE_ID),
  };

  if (!enabled) {
    return NextResponse.json({
      success: true,
      data: {
        status: "disabled",
        timestamp: new Date().toISOString(),
        enabled,
        configured,
      },
    });
  }

  if (!configured.webhook) {
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          timestamp: new Date().toISOString(),
          enabled,
          configured,
          error: "webhook_secret_missing",
        },
      },
      { status: 503 }
    );
  }

  try {
    const health = await convexServerCall<{
      lastEvent: {
        type: string;
        status: string;
        receivedAt: number;
        processedAt: number | null;
      } | null;
      recentQuarantinedCount: number;
      recentQuarantinedCapped: boolean;
    }>("/neetocal/webhook-events/health", {});

    return NextResponse.json({
      success: true,
      data: {
        status: "healthy",
        timestamp: new Date().toISOString(),
        enabled,
        configured,
        lastEvent: health.lastEvent,
        recentQuarantinedCount: health.recentQuarantinedCount,
        recentQuarantinedCapped: health.recentQuarantinedCapped,
      },
    });
  } catch (error) {
    console.error("[neetocal] health check failed:", error);
    return NextResponse.json(
      {
        success: false,
        data: {
          status: "unhealthy",
          timestamp: new Date().toISOString(),
          enabled,
          configured,
          error: "ledger_unreachable",
        },
      },
      { status: 503 }
    );
  }
}
