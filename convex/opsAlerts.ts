import { internalAction, internalMutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { isAdminUser } from "./admin";
import { internal } from "./_generated/api";
import { scheduleCronHeartbeat } from "./heartbeats";

/**
 * Operational alerts.
 *
 * `sendOpsAlert()` in apps/platform writes a row here before delivering to the
 * Discord webhook, so dedupe is durable across serverless instances and the
 * Admin dashboard can show what fired without opening Axiom. The row is also
 * the record of whether delivery succeeded — a missing webhook must be visible,
 * not silent.
 */

export const alertSeverity = v.union(
  v.literal("critical"),
  v.literal("warning"),
  v.literal("info")
);

const DEFAULT_DEDUPE_WINDOW_MS = 30 * 60 * 1000;
/** How long one caller owns delivery of an alert before another may retry it. */
const DELIVERY_CLAIM_MS = 60 * 1000;

/**
 * Which Convex deployment raised a direct Discord alert. Convex does not see
 * VERCEL_ENV; the configured app host is the discriminator between staging and
 * production, matching the app-side `deploymentTag`.
 */
export function convexDeploymentTag(): { environment: string; host: string } {
  // `||`, not `??`: a blank preferred row must not hide a usable fallback.
  const raw =
    process.env.NEXT_PUBLIC_URL ||
    process.env.APP_URL ||
    process.env.CONVEX_SITE_URL ||
    "";
  let host = "unknown";
  if (raw) {
    try {
      host = new URL(raw.startsWith("http") ? raw : `https://${raw}`).host;
    } catch {
      host = "unknown";
    }
  }
  return { environment: "convex", host };
}

export const recordOpsAlert = internalMutation({
  args: {
    severity: alertSeverity,
    event: v.string(),
    dedupeKey: v.string(),
    message: v.string(),
    source: v.optional(v.string()),
    entityId: v.optional(v.string()),
    /** Pre-sanitized JSON from the caller; never raw provider bodies. */
    context: v.optional(v.string()),
    dedupeWindowMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const windowMs = Math.max(
      60_000,
      args.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS
    );
    const cutoff = Date.now() - windowMs;

    const recent = await ctx.db
      .query("opsAlerts")
      .withIndex("by_dedupeKey", (q) => q.eq("dedupeKey", args.dedupeKey))
      .order("desc")
      .take(20);

    const existing = recent.find(
      (row) => row.resolvedAt === undefined && row._creationTime > cutoff
    );

    if (existing) {
      const now = Date.now();
      const claimIsFresh =
        typeof existing.deliveryClaimedAt === "number" &&
        now - existing.deliveryClaimedAt < DELIVERY_CLAIM_MS;

      if (!existing.delivered && !claimIsFresh) {
        // One caller owns delivery at a time. Without this lease, overlapping
        // calls with the same key would all post to Discord while the first
        // delivery is still in flight.
        await ctx.db.patch(existing._id, { deliveryClaimedAt: now });
        return {
          recorded: true,
          deduped: false,
          alertId: existing._id,
        };
      }

      const inFlight = !existing.delivered && claimIsFresh;
      return {
        recorded: false,
        // Do not report an in-flight delivery as deduped: a retrying worker
        // would treat "deduped" as finished and drop the alert if the current
        // delivery dies. This is retryable once DELIVERY_CLAIM_MS expires.
        deduped: !inFlight,
        inFlight,
        alertId: existing._id,
      };
    }

    const now = Date.now();
    const id = await ctx.db.insert("opsAlerts", {
      severity: args.severity,
      event: args.event.slice(0, 120),
      dedupeKey: args.dedupeKey.slice(0, 240),
      message: args.message.slice(0, 1000),
      source: args.source?.slice(0, 120),
      entityId: args.entityId?.slice(0, 240),
      context: args.context?.slice(0, 4000),
      delivered: false,
      // Claim delivery at insert time. Otherwise two overlapping calls with
      // the same key both see an unclaimed row and both post to Discord.
      deliveryClaimedAt: now,
      createdAt: now,
    });

    return { recorded: true, deduped: false, alertId: id };
  },
});

export const markOpsAlertDelivered = internalMutation({
  args: {
    id: v.id("opsAlerts"),
    delivered: v.boolean(),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const alert = await ctx.db.get(args.id);
    if (!alert) return { updated: false };
    await ctx.db.patch(args.id, {
      delivered: args.delivered,
      deliveryError: args.delivered
        ? undefined
        : (args.error ?? "unknown").slice(0, 500),
      deliveredAt: args.delivered ? Date.now() : undefined,
      // Release the delivery lease so a failed attempt can be retried.
      deliveryClaimedAt: undefined,
    });
    return { updated: true };
  },
});

/**
 * Marks every unresolved row for a dedupe key as resolved. Callers use this
 * when the condition cleared (e.g. a refund receipt succeeded on a later
 * path); the row stays for audit but stops counting in the Admin window.
 */
export const resolveOpsAlertByKey = internalMutation({
  args: { dedupeKey: v.string() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_dedupeKey", (q) => q.eq("dedupeKey", args.dedupeKey))
      .collect();

    const unresolved = rows.filter((row) => row.resolvedAt === undefined);
    await Promise.all(
      unresolved.map((row) =>
        ctx.db.patch(row._id, { resolvedAt: Date.now() })
      )
    );
    return { resolved: unresolved.length };
  },
});

/**
 * Admin summary: how many alerts fired in the window, split by event, plus
 * the recent rows. The dashboard uses `lastRatelimitFailOpenAt` for the
 * rate-limit visibility requirement.
 */
export const getOpsAlertSummary = query({
  args: { windowMs: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) throw new Error("Forbidden");

    const windowMs = Math.max(60_000, args.windowMs ?? 24 * 60 * 60 * 1000);
    const cutoff = Date.now() - windowMs;
    // Read exactly the window through the index. Taking the newest N rows
    // first silently capped totals at N during a sustained incident.
    const inWindow = await ctx.db
      .query("opsAlerts")
      .withIndex("by_createdAt", (q) => q.gte("createdAt", cutoff))
      .order("desc")
      .collect();

    const active = inWindow.filter((row) => row.resolvedAt === undefined);
    const byEvent: Record<string, number> = {};
    for (const row of active) {
      byEvent[row.event] = (byEvent[row.event] ?? 0) + 1;
    }

    const failOpen = active.find(
      (row) => row.event === "ratelimit.fail_open"
    );

    return {
      windowMs,
      total: active.length,
      // Counted over the whole window, not just the recent list below.
      undelivered: active.filter((row) => !row.delivered).length,
      byEvent,
      lastRatelimitFailOpenAt: failOpen?.createdAt ?? null,
      recent: active.slice(0, args.limit ?? 10).map((row) => ({
        id: row._id,
        severity: row.severity,
        event: row.event,
        message: row.message,
        source: row.source ?? null,
        entityId: row.entityId ?? null,
        createdAt: row._creationTime,
        delivered: row.delivered,
        deliveryError: row.deliveryError ?? null,
      })),
    };
  },
});

/**
 * Shared by the alert cron and the Admin query so both agree on what "stuck"
 * means. Deliberately excludes legacy paid orders with no fulfilment state:
 * they predate W4 and were already fulfilled.
 */
export async function collectUnfinishedPaidOrders(
  ctx: QueryCtx,
  olderThanMs: number,
  limit: number,
  offset = 0
) {
  const cutoff = Date.now() - olderThanMs;
  const unfinished = await Promise.all(
    (["pending", "fulfilling", "failed"] as const).map((state) =>
      ctx.db
        .query("orders")
        .withIndex("by_status_fulfilmentState", (q) =>
          q.eq("status", "paid").eq("fulfilmentState", state)
        )
        .collect()
    )
  );

  const lastChange = (order: {
    fulfilmentUpdatedAt?: number;
    _creationTime: number;
  }) => order.fulfilmentUpdatedAt ?? order._creationTime;

  return unfinished
    .flat()
    .filter((order) => lastChange(order) < cutoff)
    .sort((a, b) => lastChange(a) - lastChange(b))
    .slice(offset, offset + limit);
}

/**
 * Stuck-fulfilment alert cron (W6/W4), moved off Inngest to Convex.
 *
 * Gated by `OPS_STUCK_CRON_ENABLED=true` so it can shadow the Inngest cron for
 * 24h without double-alerting; the `fulfilment.stuck:<order>` dedupe key means
 * a concurrent run cannot produce a second Discord message anyway. Requires
 * `ALERT_WEBHOOK_URL` in the Convex environment.
 */
export const runStuckFulfilmentAlert = internalAction({
  args: {},
  handler: async (ctx) => {
    await scheduleCronHeartbeat(ctx, {
      cron: "ops-stuck-fulfilment",
      expectedEveryMinutes: 10,
      enabled: process.env.OPS_STUCK_CRON_ENABLED === "true",
    });

    if (process.env.OPS_STUCK_CRON_ENABLED !== "true") {
      return { skipped: true, checked: 0, alerted: 0 };
    }

    const webhook = process.env.ALERT_WEBHOOK_URL;
    const deployment = convexDeploymentTag();
    const pageSize = 50;
    let checked = 0;
    let alerted = 0;

    for (let offset = 0; offset < 500; offset += pageSize) {
      const page = await ctx.runQuery(
        internal.orders.getStuckOrdersForAlert,
        { olderThanMs: 10 * 60 * 1000, limit: pageSize, offset }
      );
      checked += page.length;

      for (const order of page) {
        const recorded = await ctx.runMutation(
          internal.opsAlerts.recordOpsAlert,
          {
            severity: "critical",
            event: "fulfilment.stuck",
            dedupeKey: `fulfilment.stuck:${order.id}`,
            message:
              "Paid order has not finished fulfilment; recover it from Admin",
            source: "convex:stuck-fulfilment-cron",
            entityId: order.id,
            dedupeWindowMs: 24 * 60 * 60 * 1000,
            context: JSON.stringify({
              orderId: order.id,
              provider: order.provider,
              fulfilmentState: order.fulfilmentState,
              fulfilmentError: order.fulfilmentError,
              paidAt: order.createdAt,
              fulfilmentUpdatedAt: order.fulfilmentUpdatedAt,
              environment: deployment.environment,
              host: deployment.host,
            }),
          }
        );

        if (!recorded.recorded || !recorded.alertId) continue;

        if (!webhook) {
          await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
            id: recorded.alertId,
            delivered: false,
            error: "ALERT_WEBHOOK_URL not configured",
          });
          continue;
        }

        const content = [
          `🚨 CRITICAL · fulfilment.stuck`,
          `Paid order ${order.id} has not finished fulfilment.`,
          `provider: ${order.provider}`,
          `state: ${order.fulfilmentState ?? "unknown"}`,
          `env: ${deployment.environment} · ${deployment.host}`,
        ].join("\n");

        try {
          const response = await fetch(webhook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              content: content.slice(0, 1900),
              allowed_mentions: { parse: [] },
            }),
            // A stalled webhook must not block later orders; the row is
            // already recorded, so the next daily window can retry it.
            signal: AbortSignal.timeout(5000),
          });
          if (!response.ok) {
            await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
              id: recorded.alertId,
              delivered: false,
              error: `http_${response.status}`,
            });
            continue;
          }
          await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
            id: recorded.alertId,
            delivered: true,
          });
          alerted += 1;
        } catch (error) {
          // Never store the webhook URL in the error; it is a credential.
          const reason =
            error instanceof Error && error.name === "TimeoutError"
              ? "timeout"
              : "network_error";
          await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
            id: recorded.alertId,
            delivered: false,
            error: reason,
          });
        }
      }

      if (page.length < pageSize) break;
    }

    return { skipped: false, checked, alerted };
  },
});
