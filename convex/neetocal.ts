import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { isAdminUser } from "./admin";
import { writeAuditLog } from "./auditLog";
import {
  NEETOCAL_QUARANTINE_REASON_CODES,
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

const NEETOCAL_PROOF_BASELINE_CUTOFF_MS = 1798139257140; // 2026-12-24T19:07:37.140Z Step127 baseline
const NEETOCAL_PROOF_BASELINE_EXPECTED = {
  total: 21,
  processed: 16,
  quarantined: 5,
  failed: 0,
  received: 0,
  invalidSignatures: 0,
} as const;
const NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS = new Set(["8wqtujz", "ksw3kqv"]);
const NEETOCAL_PROOF_APPROVED_MAPPING_SESSION_IDS = new Set([
  "q1745d8rc5b401wbp79jvag2k98mpcbq",
]);
const NEETOCAL_PROOF_APPROVED_SYNTHETIC_EMAIL =
  "synthetic.neetocal.instructor@example.test";
const NEETOCAL_PROOF_MAX_LEDGER_ROWS = 500;
const NEETOCAL_PROOF_MAX_COLLECTION_ROWS = 2000;
const NEETOCAL_PROOF_MAX_AUDIT_ROWS = 1000;
const NEETOCAL_PROOF_NAMES_ONLY_ENV = [
  "NEETOCAL_ENABLED",
  "NEETOCAL_WEBHOOK_ENABLED",
  "NEETOCAL_SYNC_ENABLED",
  "NEETOCAL_TEMPLATE_ID",
] as const;

const SAFE_PROOF_ERROR_CODES: Record<NeetoCalQuarantineReasonCode, string> = {
  missing_correlation: "MISSING_CORRELATION",
  unknown_booking_sid: "UNKNOWN_BOOKING_SID",
  ambiguous_correlation: "AMBIGUOUS_CORRELATION",
  conflicting_booking_time: "CONFLICTING_BOOKING_TIME",
  unmapped_host: "UNMAPPED_HOST",
  unmapped_link: "UNMAPPED_LINK",
  unexpected_payment_event: "UNEXPECTED_PAYMENT_EVENT",
  unrecognized_shape: "UNRECOGNIZED_SHAPE",
  stale_or_out_of_order_event: "STALE_OR_OUT_OF_ORDER_EVENT",
  vendor_error: "VENDOR_ERROR",
  internal_error: "INTERNAL_ERROR",
};

type ProofRowClassification =
  | "baseline-old"
  | "new-create"
  | "new-update"
  | "new-icloud"
  | "unexplained";

const PROOF_QUARANTINE_CODES = new Set<string>(NEETOCAL_QUARANTINE_REASON_CODES);

function isProofRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function proofIsoOrNull(ms: number | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function normalizeProofType(value: string): "create" | "update" | "cancel" | "unknown" {
  return value === "create" || value === "update" || value === "cancel"
    ? value
    : "unknown";
}

function normalizeProofReason(
  value: string | undefined
): NeetoCalQuarantineReasonCode | null {
  return value && PROOF_QUARANTINE_CODES.has(value)
    ? (value as NeetoCalQuarantineReasonCode)
    : null;
}

function proofSafeErrorCode(
  reason: NeetoCalQuarantineReasonCode | null,
  hasStoredError: boolean
): string | null {
  if (reason) return SAFE_PROOF_ERROR_CODES[reason];
  return hasStoredError ? "UNSPECIFIED_ERROR" : null;
}

function proofSafeMappingSessionId(
  mappingSessionId: unknown,
  allowlist: ReadonlySet<string> = NEETOCAL_PROOF_APPROVED_MAPPING_SESSION_IDS
): string | null {
  if (mappingSessionId === undefined || mappingSessionId === null) return null;
  const id = String(mappingSessionId);
  return allowlist.has(id) ? id : null;
}

function proofSafeBookingSid(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return NEETOCAL_PROOF_APPROVED_SYNTHETIC_SIDS.has(trimmed) ? trimmed : null;
}

function classifyProofRow(
  row: Doc<"neetocalWebhookEvents">,
  approvedMappingSessionIds: ReadonlySet<string>
): ProofRowClassification {
  if (
    typeof row.receivedAt === "number" &&
    Number.isFinite(row.receivedAt) &&
    row.receivedAt <= NEETOCAL_PROOF_BASELINE_CUTOFF_MS
  ) {
    return "baseline-old";
  }
  const type = normalizeProofType(row.type);
  const sid = proofSafeBookingSid(row.bookingSid);
  const reason = normalizeProofReason(row.quarantineReasonCode);
  if (
    sid === "ksw3kqv" &&
    row.status === "quarantined" &&
    reason === "unknown_booking_sid" &&
    (type === "create" || type === "update" || type === "cancel")
  ) {
    return "new-icloud";
  }
  const safeMappingId = proofSafeMappingSessionId(
    row.mappingSessionId,
    approvedMappingSessionIds
  );
  if (
    sid === "8wqtujz" &&
    row.status === "processed" &&
    row.signatureValid === true &&
    row.mappedBy === "neetocal_webhook" &&
    safeMappingId !== null &&
    (type === "create" || type === "update") &&
    !row.quarantineReasonCode &&
    !row.error
  ) {
    return type === "create" ? "new-create" : "new-update";
  }
  return "unexplained";
}

type SafeFixtureForbiddenFields = {
  metadata: boolean | null;
  link: boolean | null;
  reschedule: boolean | null;
  payment: boolean | null;
  error: boolean | null;
  root_event_fields: boolean | null;
};

type SafeFixtureInspection = {
  hosts_object_array_single: boolean | null;
  host_email_matches_approved_synthetic_test: boolean | null;
  forbidden_field_presence: SafeFixtureForbiddenFields;
};

type ProofPackageRowProjection = {
  rowId: string;
  receivedAtUtc: string | null;
  processedAtUtc: string | null;
  mappedAtUtc: string | null;
  type: string;
  status: string;
  signatureValid: boolean;
  bookingSid: string | null;
  quarantineReasonCode: NeetoCalQuarantineReasonCode | null;
  errorCode: string | null;
  mappingSessionId: string | null;
  mappingSource: "webhook_rule" | "admin_manual" | null;
  classification: ProofRowClassification;
};

type ProofPackageQueryResult = {
  schemaVersion: number;
  baselineCutoffUtc: string;
  environment: {
    service: string;
    route: string;
    namesOnlyEnv: string[];
    healthStatus: null;
    deploymentCommit: null;
    convexDeployment: null;
    convexDeploymentMismatch: null;
  };
  ledger: {
    counts: {
      total: number;
      processed: number;
      quarantined: number;
      failed: number;
      received: number;
      invalidSignatures: number;
      duplicateRows: number;
      quarantineReasonBreakdown: Record<NeetoCalQuarantineReasonCode, number>;
    };
    baselineComparison: {
      expectedTotal: number;
      expectedProcessed: number;
      expectedQuarantined: number;
      expectedFailed: number;
      expectedReceived: number;
      expectedInvalidSignatures: number;
      observedTotal: number;
      observedProcessed: number;
      observedQuarantined: number;
      observedFailed: number;
      observedReceived: number;
      observedInvalidSignatures: number;
      countsMatchExpected: boolean;
    };
    classificationCounts: Record<ProofRowClassification, number>;
    rows: ProofPackageRowProjection[];
  };
  fixtureBooleans: {
    rows: Array<{
      rowId: string;
      method: string;
      sid_matches_approved_constant: boolean;
      hosts_object_array_single: boolean | null;
      host_email_matches_approved_synthetic_test: boolean | null;
      forbidden_field_presence: SafeFixtureForbiddenFields;
      status_processed: boolean;
      signature_valid: boolean;
      no_duplicate: boolean;
    }>;
  };
  iCloudProof: {
    providerConnectionStateTimeline: Array<{
      atUtc: string;
      status: "connected" | "needs_reconnecting" | "not_connected";
    }>;
    lifecycle: Array<{
      bookingSid: string | null;
      type: string;
      status: string;
      receivedAtUtc: string | null;
      processedAtUtc: string | null;
    }>;
    busySlotCheck: boolean | null;
    syncLagSeconds: number | null;
    reconnectBehavior: string | null;
    vendorEmailsDisabled: boolean | null;
    unintendedSends: number | null;
  };
  ciDeployReview: {
    commitSha: string | null;
    treeSha: string | null;
    testsStatus: string | null;
    reviewGate: string | null;
    deployRun: string | null;
    smoke: string | null;
    independentReview: string | null;
  };
  invariants: {
    counts: {
      sessionsTotal: number;
      sessionsNonDeleted: number;
      bookingsTotal: number;
      instructorsTotal: number;
      instructorsNonDeleted: number;
    };
    syntheticSessions: Array<{
      id: string;
      status: string;
      scheduledAtUtc: string | null;
      neetoBookingSid: string | null;
    }>;
    syntheticInstructor: {
      id: string;
      isActive: boolean | null;
      isNew: boolean | null;
      isListed: boolean | null;
      deleted: boolean;
      emailMatchesApprovedSyntheticTest: boolean;
    } | null;
    ksw3kqvAbsentAsHuckleberryBooking: boolean;
    adminAuditCounts: {
      neetocal_webhook_requeue: number;
      neetocal_webhook_manual_map: number;
    };
    adminBaselineMutationCount: number;
  };
};

/**
 * Derives safe fixture booleans from the stored body WITHOUT returning any
 * payload bytes, host values, addresses, or free-form fields. Returns nulls if
 * the body is absent/purged or unparseable.
 */
function inspectSafeFixtureShape(rawPayload: string | undefined): SafeFixtureInspection {
  const unavailable: SafeFixtureInspection = {
    hosts_object_array_single: null,
    host_email_matches_approved_synthetic_test: null,
    forbidden_field_presence: {
      metadata: null,
      link: null,
      reschedule: null,
      payment: null,
      error: null,
      root_event_fields: null,
    },
  };
  if (!rawPayload) return unavailable;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return unavailable;
  }
  if (!isProofRecord(parsed) || !isProofRecord(parsed.webhook)) {
    return unavailable;
  }
  const root = parsed;
  const wrapper = parsed.webhook;
  const metadata = isProofRecord(wrapper.metadata)
    ? wrapper.metadata
    : isProofRecord(root.metadata)
      ? root.metadata
      : null;
  const hosts = wrapper.hosts;
  const hostsObjectArraySingle =
    Array.isArray(hosts) &&
    hosts.length === 1 &&
    isProofRecord(hosts[0]);
  let hostEmailMatches = false;
  if (hostsObjectArraySingle) {
    const email = (hosts[0] as Record<string, unknown>).email;
    hostEmailMatches =
      typeof email === "string" &&
      email.trim().toLowerCase() === NEETOCAL_PROOF_APPROVED_SYNTHETIC_EMAIL;
  }
  const hasKey = (
    record: Record<string, unknown> | null,
    keys: string[]
  ): boolean => Boolean(record && keys.some((key) => key in record));
  const linkKeys = ["link_sid", "linkSid", "link"];
  const rescheduleKeys = [
    "reschedule_details",
    "new_start",
    "new_end",
    "start_time",
    "end_time",
  ];
  const rootEventKeys = [
    "id",
    "event_id",
    "eventId",
    "type",
    "event",
    "event_type",
    "eventType",
    "event_name",
  ];
  const paymentRegex = /(payment|refund|charge|payout)/i;
  const paymentKeyRegex = /(payment|refund|charge|payout|paid|amount|currency)/i;
  const hasPaymentField = (value: unknown, depth = 0): boolean => {
    if (depth > 5 || value === null || typeof value !== "object") return false;
    if (Array.isArray(value)) {
      return value.some((item) => hasPaymentField(item, depth + 1));
    }
    return Object.entries(value as Record<string, unknown>).some(
      ([key, child]) => paymentKeyRegex.test(key) || hasPaymentField(child, depth + 1)
    );
  };
  const paymentSignal = [
    wrapper.method,
    wrapper.event_type,
    wrapper.event,
    wrapper.kind,
    wrapper.type,
    metadata?.event_type,
    metadata?.event,
    metadata?.kind,
    metadata?.type,
    root.event_type,
    root.event,
    root.kind,
    root.type,
  ].some((value) => typeof value === "string" && paymentRegex.test(value));
  const rawError = wrapper.error;
  const errorPresent =
    rawError !== undefined &&
    rawError !== null &&
    rawError !== false &&
    (typeof rawError !== "string" || rawError.trim().length > 0);
  return {
    hosts_object_array_single: hostsObjectArraySingle,
    host_email_matches_approved_synthetic_test: hostEmailMatches,
    forbidden_field_presence: {
      metadata: wrapper.metadata !== undefined || root.metadata !== undefined,
      link: hasKey(wrapper, linkKeys) || hasKey(metadata, linkKeys),
      reschedule: hasKey(wrapper, rescheduleKeys) || hasKey(metadata, rescheduleKeys),
      payment: paymentSignal || hasPaymentField(root),
      error: errorPresent,
      root_event_fields: hasKey(root, rootEventKeys),
    },
  };
}

function containsExactString(value: unknown, target: string, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return value === target;
  if (Array.isArray(value)) {
    return value.some((item) => containsExactString(item, target, depth + 1));
  }
  if (isProofRecord(value)) {
    return Object.values(value).some((item) =>
      containsExactString(item, target, depth + 1)
    );
  }
  return false;
}

/**
 * Admin-only, read-only, sanitized proof-package query (Step 163/168).
 *
 * Returns only allowlisted fields. Never returns raw payload/body/hash/hosts/
 * email/PII/secrets. Bounded and fail-closed when collection limits are hit.
 */
export const getNeetoCalProofPackageForAdmin = query({
  args: {},
  handler: async (ctx): Promise<ProofPackageQueryResult> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    await requireAdmin(ctx, identity.subject);

    const ledgerRows = await ctx.db
      .query("neetocalWebhookEvents")
      .withIndex("by_receivedAt")
      .take(NEETOCAL_PROOF_MAX_LEDGER_ROWS + 1);
    if (ledgerRows.length > NEETOCAL_PROOF_MAX_LEDGER_ROWS) {
      throw new Error("Proof package projection exceeds ledger row limit");
    }

    const sessions = await ctx.db
      .query("sessions")
      .take(NEETOCAL_PROOF_MAX_COLLECTION_ROWS + 1);
    if (sessions.length > NEETOCAL_PROOF_MAX_COLLECTION_ROWS) {
      throw new Error("Proof package projection exceeds sessions limit");
    }
    const instructors = await ctx.db
      .query("instructors")
      .take(NEETOCAL_PROOF_MAX_COLLECTION_ROWS + 1);
    if (instructors.length > NEETOCAL_PROOF_MAX_COLLECTION_ROWS) {
      throw new Error("Proof package projection exceeds instructors limit");
    }
    const bookings = await ctx.db
      .query("bookings")
      .take(NEETOCAL_PROOF_MAX_COLLECTION_ROWS + 1);
    if (bookings.length > NEETOCAL_PROOF_MAX_COLLECTION_ROWS) {
      throw new Error("Proof package projection exceeds bookings limit");
    }

    const approvedMappingSessionIds = new Set<string>(
      NEETOCAL_PROOF_APPROVED_MAPPING_SESSION_IDS
    );
    for (const session of sessions) {
      if (session.neetoBookingSid === "8wqtujz") {
        approvedMappingSessionIds.add(String(session._id));
      }
    }

    const bodyHashCounts = new Map<string, number>();
    const fingerprintCounts = new Map<string, number>();
    for (const row of ledgerRows) {
      bodyHashCounts.set(row.bodyHash, (bodyHashCounts.get(row.bodyHash) ?? 0) + 1);
      if (row.payloadFingerprint) {
        fingerprintCounts.set(
          row.payloadFingerprint,
          (fingerprintCounts.get(row.payloadFingerprint) ?? 0) + 1
        );
      }
    }

    const rowsByClassification: Record<ProofRowClassification, number> = {
      "baseline-old": 0,
      "new-create": 0,
      "new-update": 0,
      "new-icloud": 0,
      unexplained: 0,
    };
    let total = 0;
    let processed = 0;
    let quarantined = 0;
    let failed = 0;
    let received = 0;
    let invalidSignatures = 0;
    let duplicateRows = 0;
    const quarantineBreakdown = Object.fromEntries(
      NEETOCAL_QUARANTINE_REASON_CODES.map((code) => [code, 0])
    ) as Record<NeetoCalQuarantineReasonCode, number>;
    let baselineTotal = 0;
    let baselineProcessed = 0;
    let baselineQuarantined = 0;
    let baselineFailed = 0;
    let baselineReceived = 0;
    let baselineInvalidSignatures = 0;

    const safeRows = ledgerRows.map((row) => {
      total += 1;
      if (row.status === "processed") processed += 1;
      else if (row.status === "quarantined") quarantined += 1;
      else if (row.status === "failed") failed += 1;
      else if (row.status === "received") received += 1;
      if (!row.signatureValid) invalidSignatures += 1;
      const duplicate =
        (bodyHashCounts.get(row.bodyHash) ?? 0) > 1 ||
        (row.payloadFingerprint
          ? (fingerprintCounts.get(row.payloadFingerprint) ?? 0) > 1
          : false);
      if (duplicate) duplicateRows += 1;
      const reason = normalizeProofReason(row.quarantineReasonCode);
      if (reason) quarantineBreakdown[reason] += 1;
      const classification = classifyProofRow(row, approvedMappingSessionIds);
      rowsByClassification[classification] += 1;
      const isBaseline = classification === "baseline-old";
      if (isBaseline) {
        baselineTotal += 1;
        if (row.status === "processed") baselineProcessed += 1;
        else if (row.status === "quarantined") baselineQuarantined += 1;
        else if (row.status === "failed") baselineFailed += 1;
        else if (row.status === "received") baselineReceived += 1;
        if (!row.signatureValid) baselineInvalidSignatures += 1;
      }
      return {
        raw: row,
        safe: {
          rowId: String(row._id),
          receivedAtUtc: proofIsoOrNull(row.receivedAt),
          processedAtUtc: proofIsoOrNull(row.processedAt),
          mappedAtUtc: proofIsoOrNull(row.mappedAt),
          type: normalizeProofType(row.type),
          status: row.status,
          signatureValid: row.signatureValid,
          bookingSid: proofSafeBookingSid(row.bookingSid),
          quarantineReasonCode: reason,
          errorCode: proofSafeErrorCode(reason, typeof row.error === "string" && row.error.length > 0),
          mappingSessionId: proofSafeMappingSessionId(
            row.mappingSessionId,
            approvedMappingSessionIds
          ),
          mappingSource: row.mappingSessionId
            ? row.mappedBy === "neetocal_webhook"
              ? ("webhook_rule" as const)
              : ("admin_manual" as const)
            : null,
          classification,
        },
      };
    });

    safeRows.sort((a, b) => {
      if (a.raw.receivedAt !== b.raw.receivedAt) {
        return a.raw.receivedAt - b.raw.receivedAt;
      }
      return String(a.raw._id).localeCompare(String(b.raw._id));
    });

    const fixtureRows = safeRows
      .filter(
        (entry) =>
          entry.safe.classification === "new-create" ||
          entry.safe.classification === "new-update"
      )
      .map((entry) => {
        const inspection = inspectSafeFixtureShape(entry.raw.rawPayload);
        const method = entry.safe.type === "create" ? "create" : "update";
        return {
          rowId: entry.safe.rowId,
          method,
          sid_matches_approved_constant: entry.raw.bookingSid === "8wqtujz",
          hosts_object_array_single: inspection.hosts_object_array_single,
          host_email_matches_approved_synthetic_test:
            inspection.host_email_matches_approved_synthetic_test,
          forbidden_field_presence: inspection.forbidden_field_presence,
          status_processed: entry.raw.status === "processed",
          signature_valid: entry.raw.signatureValid,
          no_duplicate:
            (bodyHashCounts.get(entry.raw.bodyHash) ?? 0) === 1 &&
            (!entry.raw.payloadFingerprint ||
              (fingerprintCounts.get(entry.raw.payloadFingerprint) ?? 0) === 1),
        };
      })
      .sort((a, b) => a.rowId.localeCompare(b.rowId));

    const iCloudLifecycle = safeRows
      .filter((entry) => entry.safe.classification === "new-icloud")
      .map((entry) => ({
        bookingSid: entry.safe.bookingSid,
        type: entry.safe.type,
        status: entry.safe.status,
        receivedAtUtc: entry.safe.receivedAtUtc,
        processedAtUtc: entry.safe.processedAtUtc,
      }));

    const syntheticSessionDocs = sessions
      .filter((session) => session.neetoBookingSid === "8wqtujz")
      .sort((a, b) => String(a._id).localeCompare(String(b._id)));
    const syntheticSessions = syntheticSessionDocs.map((session) => ({
      id: String(session._id),
      status: session.status,
      scheduledAtUtc: proofIsoOrNull(session.scheduledAt),
      neetoBookingSid: proofSafeBookingSid(session.neetoBookingSid),
    }));
    let syntheticInstructor: {
      id: string;
      isActive: boolean | null;
      isNew: boolean | null;
      isListed: boolean | null;
      deleted: boolean;
      emailMatchesApprovedSyntheticTest: boolean;
    } | null = null;
    if (syntheticSessionDocs.length > 0) {
      const instructor = await ctx.db.get(syntheticSessionDocs[0].instructorId);
      if (instructor) {
        syntheticInstructor = {
          id: String(instructor._id),
          isActive: instructor.isActive ?? null,
          isNew: instructor.isNew ?? null,
          isListed: instructor.isListed ?? null,
          deleted: instructor.deletedAt !== undefined,
          emailMatchesApprovedSyntheticTest:
            typeof instructor.email === "string" &&
            instructor.email.trim().toLowerCase() ===
              NEETOCAL_PROOF_APPROVED_SYNTHETIC_EMAIL,
        };
      }
    }

    const auditActions = [
      "neetocal_webhook_requeue",
      "neetocal_webhook_manual_map",
    ] as const;
    const auditCounts: Record<(typeof auditActions)[number], number> = {
      neetocal_webhook_requeue: 0,
      neetocal_webhook_manual_map: 0,
    };
    for (const action of auditActions) {
      const auditRows = await ctx.db
        .query("auditLogs")
        .withIndex("by_action", (q) => q.eq("action", action))
        .take(NEETOCAL_PROOF_MAX_AUDIT_ROWS + 1);
      if (auditRows.length > NEETOCAL_PROOF_MAX_AUDIT_ROWS) {
        throw new Error("Proof package projection exceeds audit log limit");
      }
      auditCounts[action] = auditRows.length;
    }

    const baselineComparison = {
      expectedTotal: NEETOCAL_PROOF_BASELINE_EXPECTED.total,
      expectedProcessed: NEETOCAL_PROOF_BASELINE_EXPECTED.processed,
      expectedQuarantined: NEETOCAL_PROOF_BASELINE_EXPECTED.quarantined,
      expectedFailed: NEETOCAL_PROOF_BASELINE_EXPECTED.failed,
      expectedReceived: NEETOCAL_PROOF_BASELINE_EXPECTED.received,
      expectedInvalidSignatures: NEETOCAL_PROOF_BASELINE_EXPECTED.invalidSignatures,
      observedTotal: baselineTotal,
      observedProcessed: baselineProcessed,
      observedQuarantined: baselineQuarantined,
      observedFailed: baselineFailed,
      observedReceived: baselineReceived,
      observedInvalidSignatures: baselineInvalidSignatures,
      countsMatchExpected:
        baselineTotal === NEETOCAL_PROOF_BASELINE_EXPECTED.total &&
        baselineProcessed === NEETOCAL_PROOF_BASELINE_EXPECTED.processed &&
        baselineQuarantined === NEETOCAL_PROOF_BASELINE_EXPECTED.quarantined &&
        baselineFailed === NEETOCAL_PROOF_BASELINE_EXPECTED.failed &&
        baselineReceived === NEETOCAL_PROOF_BASELINE_EXPECTED.received &&
        baselineInvalidSignatures === NEETOCAL_PROOF_BASELINE_EXPECTED.invalidSignatures,
    };

    return {
      schemaVersion: 1,
      baselineCutoffUtc: new Date(NEETOCAL_PROOF_BASELINE_CUTOFF_MS).toISOString(),
      environment: {
        service: "platform",
        route: "/api/admin/neetocal/proof-package",
        namesOnlyEnv: [...NEETOCAL_PROOF_NAMES_ONLY_ENV],
        healthStatus: null,
        deploymentCommit: null,
        convexDeployment: null,
        convexDeploymentMismatch: null,
      },
      ledger: {
        counts: {
          total,
          processed,
          quarantined,
          failed,
          received,
          invalidSignatures,
          duplicateRows,
          quarantineReasonBreakdown: quarantineBreakdown,
        },
        baselineComparison,
        classificationCounts: rowsByClassification,
        rows: safeRows.map((entry) => entry.safe),
      },
      fixtureBooleans: { rows: fixtureRows },
      iCloudProof: {
        providerConnectionStateTimeline: [],
        lifecycle: iCloudLifecycle,
        busySlotCheck: null,
        syncLagSeconds: null,
        reconnectBehavior: null,
        vendorEmailsDisabled: null,
        unintendedSends: null,
      },
      ciDeployReview: {
        commitSha: null,
        treeSha: null,
        testsStatus: null,
        reviewGate: null,
        deployRun: null,
        smoke: null,
        independentReview: null,
      },
      invariants: {
        counts: {
          sessionsTotal: sessions.length,
          sessionsNonDeleted: sessions.filter((session) => !session.deletedAt).length,
          bookingsTotal: bookings.length,
          instructorsTotal: instructors.length,
          instructorsNonDeleted: instructors.filter(
            (instructor) => !instructor.deletedAt
          ).length,
        },
        syntheticSessions,
        syntheticInstructor,
        ksw3kqvAbsentAsHuckleberryBooking: !bookings.some((booking) =>
          containsExactString(booking, "ksw3kqv")
        ),
        adminAuditCounts: auditCounts,
        adminBaselineMutationCount:
          auditCounts.neetocal_webhook_requeue +
          auditCounts.neetocal_webhook_manual_map,
      },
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
