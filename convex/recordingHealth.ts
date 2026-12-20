import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import {
  RECORDING_HEALTH_BACKFILL_DAYS,
  RECORDING_HEALTH_BACKFILL_WINDOW_MS,
  RECORDING_HEALTH_RETENTION_MS,
  isRecordingHealthIdempotencyKey,
  isRecordingHealthKeyHash,
  isRecordingHealthSessionRef,
  sanitizeRecordingHealthCheckId,
  sanitizeRecordingHealthText,
  startOfUtcDayForRecordingHealth,
  utcDayForRecordingHealth,
  type StoredHealthCheckOutcome,
  type StoredHealthStatus,
  type StoredRecordingHealthCheck,
} from "./lib/recordingHealthPolicy";

/**
 * Tech Queue #52 — read-only candidate source + sanitized result/state storage
 * for the approved hybrid (new + daily catchup) scheduling rollout.
 *
 * Privacy/security invariants:
 *   - Candidate selection reads `sessions` metadata only; it never reads media
 *     or B2 objects and never writes to recording/session data.
 *   - Candidate query returns safe hashes + opaque session id needed by the
 *     orchestration wrapper; raw `recordingUrl` is never returned by the
 *     candidate query, persisted, or logged.
 *   - The child `recording-health-check` task fetches raw session metadata
 *     only in process memory over the authenticated internal HTTP route.
 *   - Stored result rows are sanitized again here (defense in depth) and are
 *     purged after 180 days by `purgeExpiredRecordingHealthResults`.
 *   - No student/instructor notification or hide/remove path exists here.
 *   - The known Step74 failing candidate is NOT suppressed/excluded: every
 *     eligible recording (including that hash when checked) is reported in
 *     ops-only results/digest.
 */

const DAY_CONTEXT_TAKE_LIMIT = 200;
const PURGE_BATCH_DEFAULT = 200;
const PURGE_BATCH_MAX = 500;
const CANDIDATE_PAGE_SIZE = 100;
const CANDIDATE_MAX_PAGES = 50;
const HISTORY_PAGE_SIZE = 200;
const HISTORY_MAX_PAGES = 20;
const MAX_STORED_CHECKS = 50;
const EXPIRY_HANDLING =
  "Indexed by_recordingExpiresAt range recordingExpiresAt >= now; expired-past and missing-expiry rows are excluded from selection. No media access during selection.";

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeNow(value: unknown): number {
  return finitePositive(value) ? value : Date.now();
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return bytesToHex(new Uint8Array(digest));
}

export type RecordingHealthCandidate = {
  /** Opaque Convex session id needed only by the internal orchestration wrapper. */
  sessionId: string;
  sessionIdRef: string;
  recordingKeyHash: string;
  readyAt: number;
  recordingDurationSeconds: number;
  recordingExpiresAt: number | null;
  recordingTransferUpdatedAt: number | null;
};

export type RecordingHealthCandidateExclusions = {
  scannedRows: number;
  deleted: number;
  transferNotReady: number;
  missingOrInvalidKey: number;
  cleanupNotDone: number;
  missingOrNonPositiveDuration: number;
  missingArtifact: number;
  outsideBackfillWindow: number;
};

export type RecordingHealthCandidateResponse = {
  generatedAt: number;
  backfillDays: number;
  backfillWindowMs: number;
  candidates: RecordingHealthCandidate[];
  excluded: RecordingHealthCandidateExclusions;
  truncated: boolean;
  expiryHandling: string;
};

export type RecordingHealthSessionMetadata = {
  sessionId: string;
  recordingUrl?: string;
  recordingTransferStatus?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: string;
  recordingDailyCleanupUpdatedAt?: number;
};

export type RecordingHealthDayContextResponse = {
  generatedAt: number;
  day: string;
  dayStart: number;
  dayEnd: number;
  dailyCheckCount: number;
  checkedIdempotencyKeys: string[];
  previouslyCheckedKeyHashes: string[];
  historyTruncated: boolean;
};

export type RecordingHealthStoredResultView = {
  sessionIdRef: string;
  recordingKeyHash: string;
  sweepPath: "new" | "catchup";
  idempotencyKey: string;
  status: StoredHealthStatus;
  checks: StoredRecordingHealthCheck[];
  checkedAt: number;
  recordedAt: number;
  retainUntil: number;
  infrastructureFailure: boolean;
  deploymentVersion?: string;
};

export type RecordingHealthRolloutStateResponse = {
  key: string;
  shadowStartedAt: number;
  createdAt: number;
  updatedAt: number;
};

export type InsertRecordingHealthResultResponse = {
  inserted: boolean;
  id: Id<"recordingHealthResults">;
  recordedAt: number;
  retainUntil: number;
};

export type PurgeExpiredRecordingHealthResultsResponse = {
  purged: number;
  scheduledMore: boolean;
  now: number;
};

function recordingReadyAt(session: {
  recordingTransferUpdatedAt?: number;
  recordingDailyCleanupUpdatedAt?: number;
  callEndedAt?: number;
  _creationTime: number;
}): number {
  return (
    session.recordingTransferUpdatedAt ??
    session.recordingDailyCleanupUpdatedAt ??
    session.callEndedAt ??
    session._creationTime
  );
}

/**
 * Read-only eligible candidate query for the 30-day backfill window:
 *   ready transfer, cleanup done, positive duration, `.mp4` key under
 *   `recordings/`, hasRecordingArtifact, not deleted, not expired past, and
 *   ready within [now - 30d, now].
 *
 * Expired-past rows are excluded and reported; rows with missing/invalid
 * expiry are not silently dropped (they remain eligible and the health check
 * will report the retention failure honestly).
 */
export const listEligibleRecordingHealthCandidates = internalQuery({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<RecordingHealthCandidateResponse> => {
    const now = normalizeNow(args.now);
    const since = now - RECORDING_HEALTH_BACKFILL_WINDOW_MS;

    const excluded: RecordingHealthCandidateExclusions = {
      scannedRows: 0,
      deleted: 0,
      transferNotReady: 0,
      missingOrInvalidKey: 0,
      cleanupNotDone: 0,
      missingOrNonPositiveDuration: 0,
      missingArtifact: 0,
      outsideBackfillWindow: 0,
    };
    const candidates: RecordingHealthCandidate[] = [];
    let cursor: string | null = null;
    let truncated = false;

    for (let pageIndex = 0; pageIndex < CANDIDATE_MAX_PAGES; pageIndex += 1) {
      const page = await ctx.db
        .query("sessions")
        .withIndex("by_recordingExpiresAt", (q) =>
          q.gte("recordingExpiresAt", now)
        )
        .paginate({ cursor, numItems: CANDIDATE_PAGE_SIZE });

      for (const session of page.page) {
        excluded.scannedRows += 1;
        if (session.deletedAt !== undefined) {
          excluded.deleted += 1;
          continue;
        }
        if (session.recordingTransferStatus !== "ready") {
          excluded.transferNotReady += 1;
          continue;
        }
        const recordingKey = session.recordingUrl;
        if (
          typeof recordingKey !== "string" ||
          !recordingKey.startsWith("recordings/") ||
          !recordingKey.toLowerCase().endsWith(".mp4")
        ) {
          excluded.missingOrInvalidKey += 1;
          continue;
        }
        if (session.recordingDailyCleanupStatus !== "done") {
          excluded.cleanupNotDone += 1;
          continue;
        }
        const duration = session.recordingDurationSeconds;
        if (!finitePositive(duration)) {
          excluded.missingOrNonPositiveDuration += 1;
          continue;
        }
        if (session.hasRecordingArtifact !== true) {
          excluded.missingArtifact += 1;
          continue;
        }
        const readyAt = recordingReadyAt(session);
        if (!Number.isFinite(readyAt) || readyAt < since || readyAt > now) {
          excluded.outsideBackfillWindow += 1;
          continue;
        }

        const sessionIdText = String(session._id);
        const [keyHashHex, sessionHashHex] = await Promise.all([
          sha256Hex(recordingKey),
          sha256Hex(sessionIdText),
        ]);

        candidates.push({
          sessionId: sessionIdText,
          sessionIdRef: `sha256:${sessionHashHex.slice(0, 16)}`,
          recordingKeyHash: `sha256:${keyHashHex}`,
          readyAt,
          recordingDurationSeconds: duration,
          recordingExpiresAt:
            typeof session.recordingExpiresAt === "number" &&
            Number.isFinite(session.recordingExpiresAt)
              ? session.recordingExpiresAt
              : null,
          recordingTransferUpdatedAt:
            typeof session.recordingTransferUpdatedAt === "number" &&
            Number.isFinite(session.recordingTransferUpdatedAt)
              ? session.recordingTransferUpdatedAt
              : null,
        });
      }

      if (page.isDone) {
        cursor = null;
        break;
      }
      if (!page.continueCursor) break;
      cursor = page.continueCursor;
      if (pageIndex === CANDIDATE_MAX_PAGES - 1) {
        truncated = true;
      }
    }

    return {
      generatedAt: now,
      backfillDays: RECORDING_HEALTH_BACKFILL_DAYS,
      backfillWindowMs: RECORDING_HEALTH_BACKFILL_WINDOW_MS,
      candidates,
      excluded,
      truncated,
      expiryHandling: EXPIRY_HANDLING,
    };
  },
});

/**
 * Internal read-only metadata source for `recording-health-check` when it runs
 * under the orchestrator (`metadataSource: "read_only_metadata"`). Raw
 * `recordingUrl` stays in request/process memory only and is never persisted or
 * logged. Gated by CONVEX_HTTP_KEY on the HTTP route.
 */
export const getRecordingHealthSessionMetadata = internalQuery({
  args: { sessionId: v.id("sessions") },
  handler: async (
    ctx,
    args
  ): Promise<RecordingHealthSessionMetadata | null> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) return null;
    return {
      sessionId: String(session._id),
      recordingUrl: session.recordingUrl,
      recordingTransferStatus: session.recordingTransferStatus,
      recordingExpiresAt: session.recordingExpiresAt,
      recordingDurationSeconds: session.recordingDurationSeconds,
      recordingDailyCleanupStatus: session.recordingDailyCleanupStatus,
      recordingDailyCleanupUpdatedAt: session.recordingDailyCleanupUpdatedAt,
    };
  },
});

/**
 * Current-UTC-day context for daily cap enforcement + per-candidate idempotency
 * skipping, plus historical checked key hashes within the 30-day backfill
 * window so catchup puts never-checked recordings ahead of daily repeats.
 */
export const getRecordingHealthDayContext = internalQuery({
  args: { now: v.optional(v.number()) },
  handler: async (
    ctx,
    args
  ): Promise<RecordingHealthDayContextResponse> => {
    const now = normalizeNow(args.now);
    const dayStart = startOfUtcDayForRecordingHealth(now);
    const rows = await ctx.db
      .query("recordingHealthResults")
      .withIndex("by_recordedAt", (q) =>
        q.gte("recordedAt", dayStart).lte("recordedAt", now)
      )
      .take(DAY_CONTEXT_TAKE_LIMIT);

    const historySince = now - RECORDING_HEALTH_BACKFILL_WINDOW_MS;
    const historyKeys = new Set<string>();
    let historyCursor: string | null = null;
    let historyTruncated = false;
    for (
      let pageIndex = 0;
      pageIndex < HISTORY_MAX_PAGES;
      pageIndex += 1
    ) {
      const page = await ctx.db
        .query("recordingHealthResults")
        .withIndex("by_recordedAt", (q) =>
          q.gte("recordedAt", historySince).lte("recordedAt", now)
        )
        .paginate({ cursor: historyCursor, numItems: HISTORY_PAGE_SIZE });
      for (const row of page.page) {
        historyKeys.add(row.recordingKeyHash);
      }
      if (page.isDone) {
        historyTruncated = false;
        break;
      }
      if (!page.continueCursor) break;
      historyCursor = page.continueCursor;
      if (pageIndex === HISTORY_MAX_PAGES - 1) {
        historyTruncated = true;
      }
    }

    return {
      generatedAt: now,
      day: utcDayForRecordingHealth(now),
      dayStart,
      dayEnd: dayStart + 24 * 60 * 60 * 1000,
      dailyCheckCount: rows.length,
      checkedIdempotencyKeys: rows.map((row) => row.idempotencyKey),
      previouslyCheckedKeyHashes: Array.from(historyKeys),
      historyTruncated,
    };
  },
});

const storedCheckValidator = v.object({
  id: v.string(),
  outcome: v.union(v.literal("pass"), v.literal("warn"), v.literal("fail")),
  reason: v.string(),
});

const storedStatusValidator = v.union(
  v.literal("pass"),
  v.literal("warn"),
  v.literal("fail")
);

function deriveStatus(
  checks: StoredRecordingHealthCheck[]
): StoredHealthStatus {
  if (checks.some((check) => check.outcome === "fail")) return "fail";
  if (checks.some((check) => check.outcome === "warn")) return "warn";
  return "pass";
}

/**
 * Persist one sanitized result row. Idempotent on `idempotencyKey`; duplicate
 * sweeps/replays return the existing row without inserting. Server `Date.now()`
 * anchors the 180-day retention window so caller-supplied timestamps cannot
 * extend or shorten retention.
 */
export const insertRecordingHealthResult = internalMutation({
  args: {
    sessionIdRef: v.string(),
    recordingKeyHash: v.string(),
    sweepPath: v.union(v.literal("new"), v.literal("catchup")),
    idempotencyKey: v.string(),
    status: storedStatusValidator,
    checks: v.array(storedCheckValidator),
    checkedAt: v.number(),
    infrastructureFailure: v.boolean(),
    deploymentVersion: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args
  ): Promise<InsertRecordingHealthResultResponse> => {
    if (!isRecordingHealthSessionRef(args.sessionIdRef)) {
      throw new Error("Invalid sanitized session reference");
    }
    if (!isRecordingHealthKeyHash(args.recordingKeyHash)) {
      throw new Error("Invalid sanitized recording key hash");
    }
    if (!isRecordingHealthIdempotencyKey(args.idempotencyKey)) {
      throw new Error("Invalid sanitized idempotency key");
    }
    if (!finitePositive(args.checkedAt)) {
      throw new Error("checkedAt must be a positive finite timestamp");
    }
    if (args.checks.length === 0) {
      throw new Error("At least one sanitized check is required");
    }
    if (args.checks.length > MAX_STORED_CHECKS) {
      throw new Error(
        `Too many sanitized checks (max ${MAX_STORED_CHECKS})`
      );
    }

    const checks: StoredRecordingHealthCheck[] = args.checks.map((check) => ({
      id: sanitizeRecordingHealthCheckId(check.id),
      outcome: check.outcome as StoredHealthCheckOutcome,
      reason: sanitizeRecordingHealthText(check.reason),
    }));
    const derived = deriveStatus(checks);
    if (derived !== args.status) {
      throw new Error("Result status does not match sanitized checks");
    }

    const existing = await ctx.db
      .query("recordingHealthResults")
      .withIndex("by_idempotencyKey", (q) =>
        q.eq("idempotencyKey", args.idempotencyKey)
      )
      .first();
    if (existing) {
      if (
        existing.sessionIdRef !== args.sessionIdRef ||
        existing.recordingKeyHash !== args.recordingKeyHash
      ) {
        throw new Error("Idempotency key collision with different recording");
      }
      return {
        inserted: false,
        id: existing._id,
        recordedAt: existing.recordedAt,
        retainUntil: existing.retainUntil,
      };
    }

    const deploymentVersion = args.deploymentVersion
      ? sanitizeRecordingHealthText(args.deploymentVersion, 120) || undefined
      : undefined;
    const recordedAt = Date.now();
    const retainUntil = recordedAt + RECORDING_HEALTH_RETENTION_MS;
    const id = await ctx.db.insert("recordingHealthResults", {
      sessionIdRef: args.sessionIdRef,
      recordingKeyHash: args.recordingKeyHash,
      sweepPath: args.sweepPath,
      idempotencyKey: args.idempotencyKey,
      status: derived,
      checks,
      checkedAt: args.checkedAt,
      recordedAt,
      retainUntil,
      infrastructureFailure: args.infrastructureFailure,
      deploymentVersion,
    });
    return { inserted: true, id, recordedAt, retainUntil };
  },
});

export const listRecordingHealthResultsForDigest = internalQuery({
  args: {
    since: v.number(),
    until: v.number(),
    limit: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args
  ): Promise<RecordingHealthStoredResultView[]> => {
    if (
      !Number.isFinite(args.since) ||
      !Number.isFinite(args.until) ||
      args.until < args.since
    ) {
      throw new Error("Invalid digest result window");
    }
    const limit = Math.max(
      1,
      Math.min(500, Math.trunc(args.limit ?? 500))
    );
    const rows = await ctx.db
      .query("recordingHealthResults")
      .withIndex("by_recordedAt", (q) =>
        q.gte("recordedAt", args.since).lte("recordedAt", args.until)
      )
      .take(limit);
    return rows
      .slice()
      .sort((a, b) => a.recordedAt - b.recordedAt)
      .map((row) => ({
        sessionIdRef: row.sessionIdRef,
        recordingKeyHash: row.recordingKeyHash,
        sweepPath: row.sweepPath,
        idempotencyKey: row.idempotencyKey,
        status: row.status,
        checks: row.checks,
        checkedAt: row.checkedAt,
        recordedAt: row.recordedAt,
        retainUntil: row.retainUntil,
        infrastructureFailure: row.infrastructureFailure,
        deploymentVersion: row.deploymentVersion,
      }));
  },
});

const ROLLOUT_STATE_KEY = "default";

export const getRecordingHealthRolloutState = internalQuery({
  args: {},
  handler: async (ctx): Promise<RecordingHealthRolloutStateResponse | null> => {
    const row = await ctx.db
      .query("recordingHealthRolloutState")
      .withIndex("by_key", (q) => q.eq("key", ROLLOUT_STATE_KEY))
      .first();
    if (!row) return null;
    return {
      key: row.key,
      shadowStartedAt: row.shadowStartedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
});

/**
 * Creates the singleton shadow-state row once; existing rows are never
 * backdated. Production callers omit `now`; the optional test seam is only
 * reachable through the internal action (the HTTP route passes no args).
 */
export type EnsureRecordingHealthRolloutStateResponse = {
  created: boolean;
  shadowStartedAt: number;
};

export const ensureRecordingHealthRolloutState = internalMutation({
  args: { now: v.optional(v.number()) },
  handler: async (
    ctx,
    args
  ): Promise<EnsureRecordingHealthRolloutStateResponse> => {
    const existing = await ctx.db
      .query("recordingHealthRolloutState")
      .withIndex("by_key", (q) => q.eq("key", ROLLOUT_STATE_KEY))
      .first();
    if (existing) {
      return { created: false, shadowStartedAt: existing.shadowStartedAt };
    }
    const now = normalizeNow(args.now);
    await ctx.db.insert("recordingHealthRolloutState", {
      key: ROLLOUT_STATE_KEY,
      shadowStartedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { created: true, shadowStartedAt: now };
  },
});

/**
 * Retention purge: deletes sanitized result rows whose `retainUntil` <= now
 * (180 days after server `recordedAt`). Batched with self-rescheduling so a
 * large backlog cannot exceed transaction limits.
 */
export const purgeExpiredRecordingHealthResults = internalMutation({
  args: {
    now: v.optional(v.number()),
    batchSize: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args
  ): Promise<PurgeExpiredRecordingHealthResultsResponse> => {
    const now = normalizeNow(args.now);
    const requestedBatch = finitePositive(args.batchSize)
      ? Math.trunc(args.batchSize)
      : PURGE_BATCH_DEFAULT;
    const batchSize = Math.max(1, Math.min(PURGE_BATCH_MAX, requestedBatch));
    const expired = await ctx.db
      .query("recordingHealthResults")
      .withIndex("by_retainUntil", (q) => q.lte("retainUntil", now))
      .take(batchSize);

    for (const row of expired) {
      await ctx.db.delete(row._id);
    }

    const scheduledMore = expired.length === batchSize;
    if (scheduledMore) {
      await ctx.scheduler.runAfter(
        0,
        internal.recordingHealth.purgeExpiredRecordingHealthResults,
        args.now === undefined
          ? { batchSize }
          : { now: args.now, batchSize }
      );
    }
    return { purged: expired.length, scheduledMore, now };
  },
});
