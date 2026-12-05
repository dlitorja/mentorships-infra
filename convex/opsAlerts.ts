import { internalMutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { isAdminUser } from "./admin";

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
      return {
        recorded: false,
        deduped: true,
        alertId: existing._id,
      };
    }

    const id = await ctx.db.insert("opsAlerts", {
      severity: args.severity,
      event: args.event.slice(0, 120),
      dedupeKey: args.dedupeKey.slice(0, 240),
      message: args.message.slice(0, 1000),
      source: args.source?.slice(0, 120),
      entityId: args.entityId?.slice(0, 240),
      context: args.context?.slice(0, 4000),
      delivered: false,
      createdAt: Date.now(),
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
