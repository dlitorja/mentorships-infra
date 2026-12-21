import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { isAdminUser } from "./admin";
import { writeAuditLog } from "./auditLog";
import {
  evaluateNeetoCalWebhookGuardrail,
  parseNeetoCalWebhookPayload,
  safeNeetoCalQuarantineSummary,
  type NeetoCalQuarantineReasonCode,
} from "./lib/neetocalWebhook";

/**
 * NeetoCal webhook ledger (P1 scaffold + N2-A quarantine/mapping guardrails).
 *
 * B2 boundary: this module records, classifies, and guards vendor deliveries.
 * It never creates a session or booking. `processed` means the delivery was
 * safely mapped/no-op'd against a pre-existing session only; unmapped,
 * ambiguous, conflicting, malformed, stale, payment, or failed deliveries are
 * quarantined/failed with a stable sanitized reason code.
 *
 * Idempotency is the raw-body hash, the optional canonical payload fingerprint
 * (same JSON with different key order/whitespace), plus a vendor event id when
 * present (NeetoCal wrapper payloads currently have none). Two concurrent
 * deliveries of the same body cannot both insert: the read and insert run in
 * one Convex transaction. Vendor delivery is unordered and retried ~5 hours;
 * this ledger is guardrail-only and never applies payload ordering/age.
 */

const neetocalEventStatus = v.union(
  v.literal("received"),
  v.literal("processed"),
  v.literal("quarantined"),
  v.literal("failed")
);

const neetocalQuarantineReasonCode = v.union(
  v.literal("missing_correlation"),
  v.literal("unknown_booking_sid"),
  v.literal("ambiguous_correlation"),
  v.literal("conflicting_booking_time"),
  v.literal("unmapped_host"),
  v.literal("unmapped_link"),
  v.literal("unexpected_payment_event"),
  v.literal("unrecognized_shape"),
  v.literal("stale_or_out_of_order_event"),
  v.literal("vendor_error"),
  v.literal("internal_error")
);

const SESSION_SID_WINDOW_LIMIT = 25;
const CONFLICT_WINDOW_LIMIT = 25;
// NeetoCal vendor-confirmed default duration (60 minutes). Convex sessions do
// not store an explicit end/duration yet, so overlap checks assume this
// default for neighboring scheduled sessions and fail closed on a full window.
const DEFAULT_SESSION_DURATION_MS = 60 * 60 * 1000;

type MarkWebhookEventResult = {
  updated: boolean;
};

type FailWebhookEventResult = {
  updated: boolean;
};

type ProcessWebhookEventResult =
  | {
      updated: false;
      id: Id<"neetocalWebhookEvents">;
      status: "missing";
      processed: false;
      quarantineReasonCode: null;
      error: null;
      mappingSessionId: null;
    }
  | {
      updated: false;
      id: Id<"neetocalWebhookEvents">;
      status: "received" | "processed" | "quarantined" | "failed";
      processed: boolean;
      quarantineReasonCode: NeetoCalQuarantineReasonCode | null;
      error: string | null;
      mappingSessionId: Id<"sessions"> | null;
    }
  | {
      updated: true;
      id: Id<"neetocalWebhookEvents">;
      status: "processed";
      processed: true;
      quarantineReasonCode: null;
      error: null;
      mappingSessionId: Id<"sessions">;
    }
  | {
      updated: true;
      id: Id<"neetocalWebhookEvents">;
      status: "quarantined";
      processed: false;
      quarantineReasonCode: NeetoCalQuarantineReasonCode;
      error: string;
      mappingSessionId: null;
    };

type RequeueWebhookEventResult = {
  requeued: true;
  id: Id<"neetocalWebhookEvents">;
};

type ManualMapWebhookEventResult = {
  mapped: true;
  id: Id<"neetocalWebhookEvents">;
  mappingSessionId: Id<"sessions">;
};

type AdminWebhookEventRow = {
  id: Id<"neetocalWebhookEvents">;
  providerEventId: string | null;
  type: string;
  status: "received" | "processed" | "quarantined" | "failed";
  bookingSid: string | null;
  quarantineReasonCode: NeetoCalQuarantineReasonCode | null;
  mappingSessionId: Id<"sessions"> | null;
  mappedAt: number | null;
  mappingSource: "webhook_rule" | "admin_manual" | null;
  receivedAt: number;
  processedAt: number | null;
  signatureValid: boolean;
  error: string | null;
  rawPayloadPurgedAt: number | null;
};

type RecordWebhookEventResult =
  | {
      duplicate: true;
      id: Id<"neetocalWebhookEvents">;
      status: "received" | "processed" | "quarantined" | "failed";
    }
  | {
      duplicate: false;
      id: Id<"neetocalWebhookEvents">;
      status: "received";
    };

type WebhookHealthResult = {
  lastEvent: {
    id: Id<"neetocalWebhookEvents">;
    type: string;
    status: "received" | "processed" | "quarantined" | "failed";
    receivedAt: number;
    processedAt: number | null;
  } | null;
  recentQuarantinedCount: number;
  recentQuarantinedCapped: boolean;
};

type AdminInstructorSyncStatusRow = {
  id: Id<"instructors">;
  name: string | null;
  email: string | null;
  timeZone: string | null;
  hasWorkingHours: boolean;
  blockedDateRangeCount: number;
  bufferMinutesBetweenSessions: number | null;
  minBookingLeadMinutes: number | null;
  maxBookingAdvanceDays: number | null;
  neetoTeamMemberId: string | null;
  neetoMeetingSid: string | null;
  neetoAvailableCalendarCount: number | null;
  neetoCalendarProvider: "google" | "outlook" | "icloud" | "none" | null;
  neetoSyncState: "pending" | "ready" | "failed" | "disconnected" | null;
  neetoSyncError: string | null;
  neetoSyncedAt: number | null;
};

type AdminInstructorSyncStatusResult = {
  capped: boolean;
  instructors: AdminInstructorSyncStatusRow[];
};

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
    payloadFingerprint: v.optional(v.string()),
    type: v.string(),
    bookingSid: v.optional(v.string()),
    receivedAt: v.number(),
    signatureValid: v.boolean(),
    rawPayload: v.string(),
  },
  handler: async (ctx, args): Promise<RecordWebhookEventResult> => {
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

    if (args.payloadFingerprint) {
      const byFingerprint = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_payloadFingerprint", (q) =>
          q.eq("payloadFingerprint", args.payloadFingerprint)
        )
        .first();
      if (byFingerprint) {
        return {
          duplicate: true as const,
          id: byFingerprint._id,
          status: byFingerprint.status,
        };
      }
    }

    const id = await ctx.db.insert("neetocalWebhookEvents", {
      providerEventId: args.providerEventId,
      bodyHash: args.bodyHash,
      payloadFingerprint: args.payloadFingerprint,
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
    quarantineReasonCode: v.optional(neetocalQuarantineReasonCode),
  },
  handler: async (ctx, args): Promise<MarkWebhookEventResult> => {
    const row = await ctx.db.get(args.id);
    if (!row) return { updated: false };

    await ctx.db.patch(args.id, {
      status: args.status,
      processedAt: Date.now(),
      ...(args.quarantineReasonCode
        ? { quarantineReasonCode: args.quarantineReasonCode }
        : {}),
      ...(args.error ? { error: args.error.slice(0, 500) } : {}),
    });

    return { updated: true };
  },
});

/**
 * Conditional failure mark used by the webhook route when processing throws
 * (for example, `/process` committed but its HTTP response was lost). It only
 * updates a still-`received` row, so it can never overwrite a processed or
 * quarantined outcome or leave mapping fields on a failed row.
 */
export const failWebhookEvent = internalMutation({
  args: {
    id: v.id("neetocalWebhookEvents"),
  },
  handler: async (ctx, args): Promise<FailWebhookEventResult> => {
    const row = await ctx.db.get(args.id);
    if (!row || row.status !== "received") return { updated: false };

    await ctx.db.patch(args.id, {
      status: "failed",
      processedAt: Date.now(),
      quarantineReasonCode: "internal_error",
      error: safeNeetoCalQuarantineSummary("internal_error"),
      mappingSessionId: undefined,
      mappedBy: undefined,
      mappedAt: undefined,
    });

    return { updated: true };
  },
});

/**
 * N2-A webhook guardrail processor.
 *
 * Runs after recordWebhookEvent accepted a new row. Looks up an existing
 * session only by `sessions.by_neetoBookingSid` (bounded), evaluates
 * deterministic policy checks, and patches the ledger row:
 *   - matched existing session (no conflicts) -> status processed + mapping
 *     fields; sessions/bookings are never created or mutated here.
 *   - any policy failure -> status quarantined + sanitized reason code/error.
 *
 * Idempotent: calling again on a non-received row returns its sanitized
 * current state without re-classifying or mutating anything.
 */
export const processWebhookEvent = internalMutation({
  args: {
    id: v.id("neetocalWebhookEvents"),
  },
  handler: async (ctx, args): Promise<ProcessWebhookEventResult> => {
    const row = await ctx.db.get(args.id);
    if (!row) {
      return {
        updated: false,
        id: args.id,
        status: "missing",
        processed: false,
        quarantineReasonCode: null,
        error: null,
        mappingSessionId: null,
      };
    }

    if (row.status !== "received") {
      return {
        updated: false,
        id: row._id,
        status: row.status,
        processed: row.status === "processed",
        quarantineReasonCode: row.quarantineReasonCode ?? null,
        error: row.error ?? null,
        mappingSessionId: row.mappingSessionId ?? null,
      };
    }

    const parsed = parseNeetoCalWebhookPayload(row.rawPayload);
    const shapeRecognized = parsed.recognizedShape && !parsed.shapeFailureReason;
    // Only the parsed Step 52 wrapper SID may correlate to an existing
    // session; never fall back to an arbitrary ledger row field.
    const wrapperBookingSid = shapeRecognized
      ? (parsed.bookingSid ?? "").trim()
      : "";

    let matchingSessionDocs: Doc<"sessions">[] = [];
    let correlationLookupUncertain = false;
    if (wrapperBookingSid) {
      const candidates = await ctx.db
        .query("sessions")
        .withIndex("by_neetoBookingSid", (q) =>
          q.eq("neetoBookingSid", wrapperBookingSid)
        )
        .take(SESSION_SID_WINDOW_LIMIT);
      if (candidates.length === SESSION_SID_WINDOW_LIMIT) {
        // A full bounded window could hide a live match; fail closed to
        // human quarantine instead of treating the match as safe.
        correlationLookupUncertain = true;
      } else {
        matchingSessionDocs = candidates.filter((session) => !session.deletedAt);
      }
    }

    let instructorDoc: Doc<"instructors"> | null = null;
    let hasConflictingScheduledSession = false;

    if (!correlationLookupUncertain && matchingSessionDocs.length === 1) {
      const session = matchingSessionDocs[0];
      instructorDoc = await ctx.db.get(session.instructorId);

      if (
        shapeRecognized &&
        parsed.rescheduleStartUtc !== undefined &&
        parsed.rescheduleEndUtc !== undefined &&
        !parsed.invalidTimeRange &&
        parsed.method !== "cancel"
      ) {
        const proposedStart = parsed.rescheduleStartUtc;
        const proposedEnd = parsed.rescheduleEndUtc;
        const windowStart = proposedStart - DEFAULT_SESSION_DURATION_MS;
        const conflictCandidates = await ctx.db
          .query("sessions")
          .withIndex("by_instructorId_status_scheduledAt", (q) =>
            q
              .eq("instructorId", session.instructorId)
              .eq("status", "scheduled")
              .gte("scheduledAt", windowStart)
              .lt("scheduledAt", proposedEnd)
          )
          .take(CONFLICT_WINDOW_LIMIT);
        if (conflictCandidates.length === CONFLICT_WINDOW_LIMIT) {
          hasConflictingScheduledSession = true;
        } else {
          hasConflictingScheduledSession = conflictCandidates.some(
            (other) =>
              other._id !== session._id &&
              !other.deletedAt &&
              proposedStart < other.scheduledAt + DEFAULT_SESSION_DURATION_MS &&
              other.scheduledAt < proposedEnd
          );
        }
      }
    }

    const now = Date.now();
    const decision = evaluateNeetoCalWebhookGuardrail({
      parsed,
      row: {
        type: row.type,
        bookingSid: row.bookingSid,
        signatureValid: row.signatureValid,
      },
      matchingSessions: matchingSessionDocs.map((session) => ({
        id: session._id,
        status: session.status,
        scheduledAt: session.scheduledAt,
        deletedAt: session.deletedAt,
      })),
      instructor: instructorDoc
        ? {
            email: instructorDoc.email ?? null,
            neetoMeetingSid: instructorDoc.neetoMeetingSid ?? null,
            deletedAt: instructorDoc.deletedAt ?? null,
          }
        : null,
      hasConflictingScheduledSession,
      correlationLookupUncertain,
      now,
    });

    if (decision.status === "processed") {
      await ctx.db.patch(args.id, {
        status: "processed",
        processedAt: now,
        mappingSessionId: decision.mappingSessionId,
        mappedBy: decision.mappedBy,
        mappedAt: decision.mappedAt,
        quarantineReasonCode: undefined,
        error: undefined,
      });
      return {
        updated: true,
        id: args.id,
        status: "processed",
        processed: true,
        quarantineReasonCode: null,
        error: null,
        mappingSessionId: decision.mappingSessionId,
      };
    }

    await ctx.db.patch(args.id, {
      status: "quarantined",
      processedAt: now,
      quarantineReasonCode: decision.quarantineReasonCode,
      error: decision.error,
      mappingSessionId: undefined,
      mappedBy: undefined,
      mappedAt: undefined,
    });
    return {
      updated: true,
      id: args.id,
      status: "quarantined",
      processed: false,
      quarantineReasonCode: decision.quarantineReasonCode,
      error: decision.error,
      mappingSessionId: null,
    };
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
  handler: async (
    ctx,
    args
  ): Promise<{ purged: number; scanned: number; scheduledMore: boolean }> => {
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
  handler: async (ctx): Promise<WebhookHealthResult> => {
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
  handler: async (
    ctx,
    args
  ): Promise<Doc<"neetocalWebhookEvents">[]> => {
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
    quarantineReasonCode: v.optional(neetocalQuarantineReasonCode),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<AdminWebhookEventRow[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const limit = Math.min(Math.max(args.limit ?? 50, 1), 100);
    let rows: Doc<"neetocalWebhookEvents">[];
    if (args.status && args.quarantineReasonCode) {
      const status = args.status;
      const quarantineReasonCode = args.quarantineReasonCode;
      rows = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_status_quarantineReasonCode_receivedAt", (q) =>
          q.eq("status", status).eq("quarantineReasonCode", quarantineReasonCode)
        )
        .order("desc")
        .take(limit);
    } else if (args.status) {
      const status = args.status;
      rows = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_status_receivedAt", (q) => q.eq("status", status))
        .order("desc")
        .take(limit);
    } else if (args.quarantineReasonCode) {
      const quarantineReasonCode = args.quarantineReasonCode;
      rows = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_quarantineReasonCode_receivedAt", (q) =>
          q.eq("quarantineReasonCode", quarantineReasonCode)
        )
        .order("desc")
        .take(limit);
    } else {
      rows = await ctx.db
        .query("neetocalWebhookEvents")
        .withIndex("by_receivedAt")
        .order("desc")
        .take(limit);
    }

    return rows.map((row): AdminWebhookEventRow => ({
      id: row._id,
      providerEventId: row.providerEventId ?? null,
      type: row.type,
      status: row.status,
      bookingSid: row.bookingSid ?? null,
      quarantineReasonCode: row.quarantineReasonCode ?? null,
      mappingSessionId: row.mappingSessionId ?? null,
      mappedAt: row.mappedAt ?? null,
      mappingSource: row.mappingSessionId
        ? row.mappedBy === "neetocal_webhook"
          ? "webhook_rule"
          : "admin_manual"
        : null,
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
  handler: async (
    ctx,
    args
  ): Promise<AdminInstructorSyncStatusResult> => {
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
        neetoAvailableCalendarCount: row.neetoAvailableCalendarCount ?? null,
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
  handler: async (ctx, args): Promise<RequeueWebhookEventResult> => {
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
      quarantineReasonCode: undefined,
      error: undefined,
      mappingSessionId: undefined,
      mappedBy: undefined,
      mappedAt: undefined,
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
        quarantineReasonCode: row.quarantineReasonCode ?? null,
        type: row.type,
        bookingSid: row.bookingSid ?? null,
      },
    });

    return { requeued: true as const, id: args.id };
  },
});

/**
 * N2-A admin manual mapping: link a quarantined webhook event to an EXISTING
 * session only. Never creates/imports a session or booking, requires a reason,
 * and writes an audit row. Convex's serializable mutation sees any concurrent
 * mapping first; a row that has already been processed/mapped is rejected.
 */
export const manualMapWebhookEventForAdmin = mutation({
  args: {
    id: v.id("neetocalWebhookEvents"),
    sessionId: v.id("sessions"),
    reason: v.string(),
  },
  handler: async (ctx, args): Promise<ManualMapWebhookEventResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const reason = args.reason.trim();
    if (!reason) throw new Error("A reason is required for manual mapping");

    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Webhook event not found");
    if (row.status !== "quarantined") {
      throw new Error("Only quarantined events can be manually mapped");
    }
    if (row.mappingSessionId !== undefined || row.mappedAt !== undefined) {
      throw new Error("Webhook event is already mapped");
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session || session.deletedAt) {
      throw new Error(
        "Existing session not found; manual mapping never creates sessions"
      );
    }
    if (
      session.neetoBookingSid &&
      session.neetoBookingSid !== (row.bookingSid ?? "")
    ) {
      throw new Error(
        "Existing session is mapped to a different NeetoCal booking SID"
      );
    }

    const now = Date.now();
    await ctx.db.patch(args.id, {
      status: "processed",
      processedAt: now,
      mappingSessionId: session._id,
      mappedBy: identity.subject,
      mappedAt: now,
      error: undefined,
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: "admin",
      action: "neetocal_webhook_manual_map",
      targetType: "neetocalWebhookEvent",
      targetId: args.id,
      details: reason.slice(0, 500),
      metadata: {
        previousStatus: row.status,
        quarantineReasonCode: row.quarantineReasonCode ?? null,
        mappingSessionId: session._id,
      },
    });

    return {
      mapped: true as const,
      id: args.id,
      mappingSessionId: session._id,
    };
  },
});
