import { internalAction } from "./_generated/server";
import type { ActionCtx, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

type HeartbeatContext = ActionCtx | MutationCtx;

export type CronHeartbeatArgs = {
  cron: string;
  expectedEveryMinutes: number;
  enabled?: boolean;
};

/**
 * Schedule a heartbeat without letting observability failure affect the cron.
 * The action is scheduled because most cron handlers are mutations, which
 * cannot perform network I/O.
 */
export async function scheduleCronHeartbeat(
  ctx: HeartbeatContext,
  args: CronHeartbeatArgs
): Promise<void> {
  try {
    await ctx.scheduler.runAfter(0, internal.heartbeats.emit, args);
  } catch {
    // A heartbeat is observability only. Never fail the cron because of it.
  }
}

/**
 * Emit one `cron.heartbeat` to Axiom. Requires AXIOM_TOKEN, AXIOM_DATASET,
 * and AXIOM_INGEST_URL in the Convex deployment environment. Missing config
 * is a deliberate no-op; the absence monitor will surface it separately.
 */
export const emit = internalAction({
  args: {
    cron: v.string(),
    expectedEveryMinutes: v.number(),
    enabled: v.optional(v.boolean()),
  },
  handler: async (_ctx, args) => {
    const token = process.env.AXIOM_TOKEN;
    const dataset = process.env.AXIOM_DATASET;
    const baseUrl = process.env.AXIOM_INGEST_URL;
    if (!token || !dataset || !baseUrl) {
      return { sent: false, reason: "not_configured" as const };
    }

    const timestamp = new Date().toISOString();
    try {
      const response = await fetch(
        `${baseUrl.replace(/\/$/, "")}/v1/ingest/${encodeURIComponent(dataset)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify([
            {
              _time: timestamp,
              timestamp,
              event: "cron.heartbeat",
              source: "convex.cron",
              level: "info",
              message: `cron.heartbeat:${args.cron}`,
              context: {
                cron: args.cron,
                runtime: "convex",
                expectedEveryMinutes: args.expectedEveryMinutes,
                enabled: args.enabled ?? null,
                status: "started",
              },
            },
          ]),
          signal: AbortSignal.timeout(3000),
        }
      );
      if (!response.ok) {
        return {
          sent: false,
          reason: "http_error" as const,
          status: response.status,
        };
      }
      return { sent: true };
    } catch {
      return { sent: false, reason: "fetch_failed" as const };
    }
  },
});
