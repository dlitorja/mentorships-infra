import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { isAdminUser } from "./admin";
import { writeAuditLog } from "./auditLog";

/**
 * NeetoCal webhook ledger (P1 scaffold).
 *
 * B2 boundary: this module records and classifies vendor deliveries. It does
 * not create, patch, cancel, or complete sessions. Session writes arrive in a
 * later phase, after the P0 payload capture proves the correlation field.
 *
 * Idempotency is the raw-body hash plus the vendor event id when present. Two
 * concurrent deliveries of the same body cannot both insert: the read and
 * insert run in one Convex transaction.
 */

const neetocalEventStatus = v.union(
  v.literal("received"),
  v.literal("processed"),
  v.literal("quarantined"),
  v.literal("failed")
);

/**
 * Raw vendor payloads can contain student PII (name, email, form answers).
 * Keep them long enough to debug a delivery, then clear the body. The body
 * hash and classification stay so idempotency and health still work.
 */
export const RAW_PAYLOAD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const recordWebhookEvent = internalMutation({
  args: {
    providerEventId: v.optional(v.string()),
    bodyHash: v.string(),
    type: v.string(),
    bookingSid: v.optional(v.string()),
    receivedAt: v.number(),
    signatureValid: v.boolean(),
    rawPayload: v.string(),
  },
  handler: async (ctx, args) => {
    const byHash = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_bodyHash", (q) => q.eq("bodyHash", args.bodyHash))
      .first();
    if (byHash) {
      return {
        duplicate: true as const,
        id: byHash._id,
        status: byHash.status,
      };
    }

    if (args.providerEventId) {
      const byProviderId = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_providerEventId", (q) =>
          q.eq("providerEventId", args.providerEventId)
        )
        .first();
      if (byProviderId) {
        return {
          duplicate: true as const,
          id: byProviderId._id,
          status: byProviderId.status,
        };
      }
    }

    const id = await ctx.db.insert("neetocalWebhookEvents", {
      providerEventId: args.providerEventId,
      bodyHash: args.bodyHash,
      type: args.type,
      bookingSid: args.bookingSid,
      receivedAt: args.receivedAt,
      signatureValid: args.signatureValid,
      status: "received",
      rawPayload: args.rawPayload,
      rawPayloadRetainUntil: args.receivedAt + RAW_PAYLOAD_RETENTION_MS,
    });

    return { duplicate: false as const, id, status: "received" as const };
  },
});

export const markWebhookEvent = internalMutation({
  args: {
    id: v.id("neetocalWebhookEvents"),
    status: neetocalEventStatus,
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row) return { updated: false };

    await ctx.db.patch(args.id, {
      status: args.status,
      processedAt: Date.now(),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
    });

    return { updated: true };
  },
});

/**
 * Clears expired raw payloads in bounded batches. Idempotent: already-purged
 * rows have no retain-until value, so the index range skips them.
 */
export const purgeExpiredRawPayloads = internalMutation({
  args: {
    now: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);

    const rows = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_rawPayloadRetainUntil", (q) =>
        q.gte("rawPayloadRetainUntil", 0).lt("rawPayloadRetainUntil", now)
      )
      .take(limit);

    let purged = 0;
    for (const row of rows) {
      if (!row.rawPayload) continue;
      await ctx.db.patch(row._id, {
        rawPayload: "",
        rawPayloadPurgedAt: now,
        rawPayloadRetainUntil: undefined,
      });
      purged += 1;
    }

    // If rows are still due, schedule the next bounded batch so a
    // backlog cannot outgrow the daily cadence and keep student PII
    // past the 30-day promise. The follow-up query sees the rows just
    // purged as no longer due, so an empty backlog does not reschedule.
    const remaining = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_rawPayloadRetainUntil", (q) =>
        q.gte("rawPayloadRetainUntil", 0).lt("rawPayloadRetainUntil", now)
      )
      .take(1);
    const scheduledMore = remaining.length > 0 && purged > 0;
    if (scheduledMore) {
      await ctx.scheduler.runAfter(
        0,
        internal.neetocal.purgeExpiredRawPayloads,
        {}
      );
    }

    return { purged, scanned: rows.length, scheduledMore };
  },
});

/**
 * Health read for the scaffold. Bounded: never scans the whole ledger.
 */
export const getWebhookHealth = internalQuery({
  args: {},
  handler: async (ctx) => {
    const latest = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_receivedAt")
      .order("desc")
      .take(1);

    const quarantined = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_status_receivedAt", (q) => q.eq("status", "quarantined"))
      .order("desc")
      .take(25);

    const last = latest[0] ?? null;

    return {
      lastEvent: last
        ? {
            id: last._id,
            type: last.type,
            status: last.status,
            receivedAt: last.receivedAt,
            processedAt: last.processedAt ?? null,
          }
        : null,
      recentQuarantinedCount: quarantined.length,
      recentQuarantinedCapped: quarantined.length === 25,
    };
  },
});

/** Admin/ops read for a later phase; bounded for scaffold use. */
export const listRecentWebhookEvents = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? 20, 1), 100);
    return await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_receivedAt")
      .order("desc")
      .take(limit);
  },
});

async function requireAdmin(
  ctx: QueryCtx | MutationCtx,
  subject: string
): Promise<void> {
  if (!(await isAdminUser(ctx, subject))) {
    throw new Error("Forbidden: Admin role required");
  }
}

const adminStatusFilter = v.union(
  v.literal("received"),
  v.literal("processed"),
  v.literal("quarantined"),
  v.literal("failed")
);

/**
 * Admin/ops ledger read. Sanitized: never returns rawPayload, bodyHash, or
 * the webhook secret. Raw payloads may contain student PII.
 */
export const listWebhookEventsForAdmin = query({
  args: {
    status: v.optional(adminStatusFilter),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const limit = Math.min(Math.max(args.limit ?? 50, 1), 100);
    const rows = args.status
      ? await ctx.db
          .query("neetocalWebhookEvents")
          .withIndex("by_status_receivedAt", (q) => q.eq("status", args.status!))
          .order("desc")
          .take(limit)
      : await ctx.db
          .query("neetocalWebhookEvents")
          .withIndex("by_receivedAt")
          .order("desc")
          .take(limit);

    return rows.map((row) => ({
      id: row._id,
      providerEventId: row.providerEventId ?? null,
      type: row.type,
      status: row.status,
      bookingSid: row.bookingSid ?? null,
      receivedAt: row.receivedAt,
      processedAt: row.processedAt ?? null,
      signatureValid: row.signatureValid,
      error: row.error ?? null,
      rawPayloadPurgedAt: row.rawPayloadPurgedAt ?? null,
    }));
  },
});

/**
 * Admin-only read of sanitized instructor NeetoCal projection fields for the
 * P1 dry-run status cards. Bounded and read-only: no raw config, no Google
 * refresh token, and no vendor calls or writes.
 */
function hasWorkingHoursValue(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length > 0
  );
}

export const listInstructorSyncStatusForAdmin = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200);
    const rows = await ctx.db
      .query("instructors")
      .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
      .take(limit);

    return {
      capped: rows.length === limit,
      instructors: rows.map((row) => ({
        id: row._id,
        name: row.name ?? null,
        email: row.email ?? null,
        timeZone: row.timeZone ?? null,
        hasWorkingHours: hasWorkingHoursValue(row.workingHours),
        blockedDateRangeCount: row.blockedDateRanges?.length ?? 0,
        bufferMinutesBetweenSessions:
          row.bufferMinutesBetweenSessions ?? null,
        minBookingLeadMinutes: row.minBookingLeadMinutes ?? null,
        maxBookingAdvanceDays: row.maxBookingAdvanceDays ?? null,
        neetoTeamMemberId: row.neetoTeamMemberId ?? null,
        neetoMeetingSid: row.neetoMeetingSid ?? null,
        neetoCalendarProvider: row.neetoCalendarProvider ?? null,
        neetoSyncState: row.neetoSyncState ?? null,
        neetoSyncError: row.neetoSyncError ?? null,
        neetoSyncedAt: row.neetoSyncedAt ?? null,
      })),
    };
  },
});

/**
 * P1 ops action: put a quarantined/failed delivery back into `received` so a
 * later phase's mapper can process it. This does not write sessions.
 */
export const requeueWebhookEventForAdmin = mutation({
  args: {
    id: v.id("neetocalWebhookEvents"),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Webhook event not found");
    if (row.status !== "quarantined" && row.status !== "failed") {
      throw new Error("Only quarantined or failed events can be requeued");
    }

    await ctx.db.patch(args.id, {
      status: "received",
      processedAt: undefined,
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: "admin",
      action: "neetocal_webhook_requeue",
      targetType: "neetocalWebhookEvent",
      targetId: args.id,
      details: args.note?.slice(0, 500) || "Requeued NeetoCal webhook event",
      metadata: {
        previousStatus: row.status,
        type: row.type,
        bookingSid: row.bookingSid ?? null,
      },
    });

    return { requeued: true as const, id: args.id };
  },
});
