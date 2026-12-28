/**
 * Tech Queue #52 — pure scheduling/planning/sanitization/circuit-breaker logic
 * for the approved hybrid (new + daily catchup) recording-health rollout.
 *
 * This module has no Convex/Trigger SDK imports so it can be exhaustively unit
 * tested with synthetic fixtures and dry-run without live network/B2/media/
 * Discord/Convex calls. The Trigger task wrappers supply the real dependencies.
 *
 * Approved rollout constraints encoded here:
 *   - hybrid new + daily catchup (daily UTC placeholder 04:15; no live cron in
 *     code — schedule creation is a separate explicit approval)
 *   - 30-day backfill window (candidate query filters; planner consumes the
 *     eligible candidate set)
 *   - max 2 concurrent checks; new recordings prioritized; deterministic
 *     tie-break
 *   - safety caps 20/sweep, 50/day
 *   - sanitized results retained 180 days (server retention mutation)
 *   - transient check task retry maxAttempts 3 with factor-2 backoff
 *   - ops-only, no hide/remove/student/instructor notifications
 */

import { createHash } from "node:crypto";
import type {
  HealthAlertResult,
  HealthCheckResult,
  HealthLogger,
  RecordingHealthFailureAlert,
  RecordingHealthResult,
  RecordingHealthStatus,
} from "./recording-health";

export const RECORDING_HEALTH_DAY_MS = 24 * 60 * 60 * 1000;
export const RECORDING_HEALTH_BACKFILL_DAYS = 30;
export const RECORDING_HEALTH_BACKFILL_WINDOW_MS =
  RECORDING_HEALTH_BACKFILL_DAYS * RECORDING_HEALTH_DAY_MS;
export const RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS =
  RECORDING_HEALTH_DAY_MS;
export const RECORDING_HEALTH_MAX_CONCURRENT = 2;
export const RECORDING_HEALTH_MAX_PER_SWEEP = 20;
export const RECORDING_HEALTH_MAX_PER_DAY = 50;
export const RECORDING_HEALTH_ALERT_MAX_PER_HOUR = 10;
export const RECORDING_HEALTH_ALERT_MAX_PER_DAY = 30;
export const RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS =
  RECORDING_HEALTH_DAY_MS;
export const RECORDING_HEALTH_RETENTION_DAYS = 180;
export const RECORDING_HEALTH_SHADOW_DAYS = 7;
export const RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER = "04:15";
export const RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER = "15 4 * * *";
export const RECORDING_HEALTH_SWEEP_IDEMPOTENCY_PREFIX = "recording-health:";

/** Existing Transient retry policy, updated from 2 to 3 attempts per approval. */
export const RECORDING_HEALTH_CHECK_RETRY = {
  maxAttempts: 3,
  factor: 2,
  minTimeoutInMs: 1_000,
  maxTimeoutInMs: 10_000,
  randomize: true,
} as const;

/** Child task concurrency ceiling: at most 2 recording checks at once. */
export const RECORDING_HEALTH_CHECK_CONCURRENCY = { total: 2 } as const;

export type RecordingHealthSweepPath = "new" | "catchup";

export type RecordingHealthSweepTaskPayload = {
  /** Optional deterministic clock override; defaults to current time. */
  now?: number;
  /** Selection-only dry-run: no checks persisted and no external sends. */
  dryRun?: boolean;
};

/**
 * Manual triggers keep their existing `{ now?, dryRun? }` payload. Trigger's
 * scheduled-task payload carries schedule metadata (`timestamp`, `scheduleId`,
 * etc.) and no manual overrides; ignore that metadata so scheduled runs retain
 * the existing `Date.now()` behavior. Invalid manual clock types are rejected
 * with the same validation error instead of being silently replaced.
 */
export function normalizeRecordingHealthSweepTaskPayload(
  payload: unknown
): RecordingHealthSweepTaskPayload {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  const normalized: RecordingHealthSweepTaskPayload = {};
  if ("now" in payload && payload.now !== undefined && payload.now !== null) {
    if (typeof payload.now !== "number") {
      throw new Error("now must be a positive finite timestamp");
    }
    normalized.now = payload.now;
  }
  if ("dryRun" in payload && payload.dryRun === true) {
    normalized.dryRun = true;
  }
  return normalized;
}

export type RecordingHealthMetadataSource = "payload" | "read_only_metadata";

/**
 * The legacy env-gated Resend failure email sender remains on the manual
 * task's payload path for backward compatibility (still off by default), but
 * scheduled/orchestrated #52 runs must never invoke it — Discord hard failures
 * are handled only by the separately gated ops digest path after 7 days.
 */
export function shouldUseLegacyFailureAlertSender(payload: {
  metadataSource?: RecordingHealthMetadataSource;
  disableLegacyFailureAlert?: boolean;
}): boolean {
  if (payload.disableLegacyFailureAlert === true) return false;
  if (payload.metadataSource === "read_only_metadata") return false;
  return true;
}

export type RecordingHealthCandidate = {
  /** Opaque Convex session id used only by the internal orchestration wrapper. */
  sessionId: string;
  sessionIdRef: string;
  recordingKeyHash: string;
  readyAt: number;
  recordingDurationSeconds: number;
  recordingExpiresAt: number | null;
  recordingTransferUpdatedAt?: number | null;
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

export type RecordingHealthDayContext = {
  generatedAt: number;
  day: string;
  dayStart: number;
  dayEnd: number;
  dailyCheckCount: number;
  checkedIdempotencyKeys: string[];
  previouslyCheckedKeyHashes: string[];
  historyTruncated: boolean;
};

export type SanitizedRecordingHealthCheck = {
  id: string;
  outcome: "pass" | "warn" | "fail";
  reason: string;
};

export type SanitizedRecordingHealthResultInput = {
  sessionIdRef: string;
  recordingKeyHash: string;
  sweepPath: RecordingHealthSweepPath;
  idempotencyKey: string;
  status: RecordingHealthStatus;
  checks: SanitizedRecordingHealthCheck[];
  checkedAt: number;
  infrastructureFailure: boolean;
  deploymentVersion?: string;
};

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_TOKEN_PATTERN = /\b(?:sk_|pk_|key_|token_|secret_)[A-Za-z0-9_-]+/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const RECORDING_KEY_PATTERN = /recordings\/[^\s"'`<>]+/gi;

function replaceControlCharacters(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) out += " ";
    else out += value[index];
  }
  return out;
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function sanitizeRecordingHealthText(
  value: unknown,
  maxLength = 300,
  extraSensitiveValues: readonly string[] = []
): string {
  let out = typeof value === "string" ? value : String(value ?? "");
  for (const sensitive of extraSensitiveValues) {
    if (typeof sensitive === "string" && sensitive.length > 0) {
      out = out.split(sensitive).join("[redacted]");
    }
  }
  out = out
    .replace(URL_PATTERN, "[url]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]")
    .replace(EMAIL_PATTERN, "[email]")
    .replace(RECORDING_KEY_PATTERN, "[recording-key]");
  out = replaceControlCharacters(out)
    .replace(/\s+/g, " ")
    .trim();
  const limit = finitePositive(maxLength) ? Math.trunc(maxLength) : 300;
  if (out.length > limit) {
    out = `${out.slice(0, Math.max(0, limit - 1))}…`;
  }
  return out;
}

export function sanitizeRecordingHealthCheckId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^[A-Za-z0-9_]{1,64}$/.test(raw)) return raw;
  return "unknown";
}

export function sha256HexForRecordingHealth(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function buildRecordingHealthSessionRef(sessionId: string): string {
  return `sha256:${sha256HexForRecordingHealth(sessionId).slice(0, 16)}`;
}

export function buildRecordingHealthKeyHash(recordingKey: string): string {
  return `sha256:${sha256HexForRecordingHealth(recordingKey)}`;
}

export function isRecordingHealthSessionRef(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{16}$/.test(value);
}

export function isRecordingHealthKeyHash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
}

export function utcDayForRecordingHealth(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function startOfUtcDayForRecordingHealth(now: number): number {
  return Math.floor(now / RECORDING_HEALTH_DAY_MS) * RECORDING_HEALTH_DAY_MS;
}

export function buildRecordingHealthIdempotencyKey(input: {
  now: number;
  recordingKeyHash: string;
}): string {
  if (!isRecordingHealthKeyHash(input.recordingKeyHash)) {
    throw new Error("Invalid recording key hash for idempotency key");
  }
  return `${RECORDING_HEALTH_SWEEP_IDEMPOTENCY_PREFIX}${utcDayForRecordingHealth(
    input.now
  )}:${input.recordingKeyHash}`;
}

export function isNewRecordingCandidate(
  candidate: Pick<RecordingHealthCandidate, "readyAt">,
  now: number
): boolean {
  if (!Number.isFinite(candidate.readyAt)) return false;
  return (
    candidate.readyAt <= now &&
    now - candidate.readyAt <= RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS
  );
}

/**
 * Deterministic ordering: newly ready recordings first (approved new
 * priority); within a priority group, never-checked recordings ahead of
 * previously checked repeats so catchup drains the 30-day backlog, then
 * oldest readyAt (FIFO), shorter duration, then key hash.
 */
export function sortRecordingHealthCandidates(
  candidates: readonly RecordingHealthCandidate[],
  now: number,
  previouslyCheckedKeyHashes: Iterable<string> = []
): RecordingHealthCandidate[] {
  const checkedHistory = new Set(previouslyCheckedKeyHashes);
  return candidates
    .slice()
    .sort((a, b) => {
      const aNew = isNewRecordingCandidate(a, now);
      const bNew = isNewRecordingCandidate(b, now);
      if (aNew !== bNew) return aNew ? -1 : 1;
      const aEverChecked = checkedHistory.has(a.recordingKeyHash);
      const bEverChecked = checkedHistory.has(b.recordingKeyHash);
      if (aEverChecked !== bEverChecked) return aEverChecked ? 1 : -1;
      if (a.readyAt !== b.readyAt) return a.readyAt - b.readyAt;
      if (a.recordingDurationSeconds !== b.recordingDurationSeconds) {
        return a.recordingDurationSeconds - b.recordingDurationSeconds;
      }
      if (a.recordingKeyHash !== b.recordingKeyHash) {
        return a.recordingKeyHash.localeCompare(b.recordingKeyHash);
      }
      return a.sessionIdRef.localeCompare(b.sessionIdRef);
    });
}

export type RecordingHealthSweepPlanInput = {
  path: RecordingHealthSweepPath;
  candidates: readonly RecordingHealthCandidate[];
  now: number;
  dailyCheckCount: number;
  existingIdempotencyKeys: Iterable<string>;
  previouslyCheckedKeyHashes?: Iterable<string>;
  maxPerSweep?: number;
  maxPerDay?: number;
};

export type RecordingHealthSweepPlan = {
  path: RecordingHealthSweepPath;
  now: number;
  day: string;
  maxPerSweep: number;
  maxPerDay: number;
  dailyCheckCount: number;
  remainingDaily: number;
  cap: number;
  eligibleCount: number;
  skippedAlreadyCheckedToday: number;
  skippedNotNew: number;
  dailyCapReached: boolean;
  sweepCapReached: boolean;
  neverCheckedSelected: number;
  previouslyCheckedSelected: number;
  selected: RecordingHealthCandidate[];
  deferred: RecordingHealthCandidate[];
};

export function planRecordingHealthSweep(
  input: RecordingHealthSweepPlanInput
): RecordingHealthSweepPlan {
  if (!finitePositive(input.now)) {
    throw new Error("now must be a positive finite timestamp");
  }
  const maxPerSweep =
    input.maxPerSweep === undefined
      ? RECORDING_HEALTH_MAX_PER_SWEEP
      : Math.max(0, Math.trunc(input.maxPerSweep));
  const maxPerDay =
    input.maxPerDay === undefined
      ? RECORDING_HEALTH_MAX_PER_DAY
      : Math.max(0, Math.trunc(input.maxPerDay));
  const checked = new Set(input.existingIdempotencyKeys);
  const day = utcDayForRecordingHealth(input.now);

  let skippedAlreadyCheckedToday = 0;
  let skippedNotNew = 0;
  const eligible: RecordingHealthCandidate[] = [];
  for (const candidate of input.candidates) {
    if (!isRecordingHealthKeyHash(candidate.recordingKeyHash)) continue;
    const key = `${RECORDING_HEALTH_SWEEP_IDEMPOTENCY_PREFIX}${day}:${candidate.recordingKeyHash}`;
    if (checked.has(key)) {
      skippedAlreadyCheckedToday += 1;
      continue;
    }
    if (input.path === "new" && !isNewRecordingCandidate(candidate, input.now)) {
      skippedNotNew += 1;
      continue;
    }
    eligible.push(candidate);
  }

  const previouslyCheckedKeyHashes = input.previouslyCheckedKeyHashes ?? [];
  const checkedHistory = new Set(previouslyCheckedKeyHashes);
  const sorted = sortRecordingHealthCandidates(
    eligible,
    input.now,
    previouslyCheckedKeyHashes
  );
  const dailyCheckCount =
    Number.isFinite(input.dailyCheckCount) && input.dailyCheckCount > 0
      ? Math.trunc(input.dailyCheckCount)
      : 0;
  const remainingDaily = Math.max(0, maxPerDay - dailyCheckCount);
  const cap = Math.min(maxPerSweep, remainingDaily);
  const selected = sorted.slice(0, cap);
  const deferred = sorted.slice(cap);
  return {
    path: input.path,
    now: input.now,
    day,
    maxPerSweep,
    maxPerDay,
    dailyCheckCount,
    remainingDaily,
    cap,
    eligibleCount: eligible.length,
    skippedAlreadyCheckedToday,
    skippedNotNew,
    dailyCapReached: remainingDaily <= 0,
    sweepCapReached: deferred.length > 0,
    neverCheckedSelected: selected.filter(
      (candidate) => !checkedHistory.has(candidate.recordingKeyHash)
    ).length,
    previouslyCheckedSelected: selected.filter((candidate) =>
      checkedHistory.has(candidate.recordingKeyHash)
    ).length,
    selected,
    deferred,
  };
}

/**
 * Chunk candidates into concurrent bodies. Always enforces max 2 even if the
 * caller requests a larger limit (defense in depth for approved max 2).
 */
export function chunkRecordingHealthCandidates(
  candidates: readonly RecordingHealthCandidate[],
  requestedLimit: number = RECORDING_HEALTH_MAX_CONCURRENT
): RecordingHealthCandidate[][] {
  const numeric = Number.isFinite(requestedLimit)
    ? Math.trunc(requestedLimit)
    : RECORDING_HEALTH_MAX_CONCURRENT;
  const limit = Math.max(
    1,
    Math.min(RECORDING_HEALTH_MAX_CONCURRENT, numeric)
  );
  const batches: RecordingHealthCandidate[][] = [];
  for (let index = 0; index < candidates.length; index += limit) {
    batches.push(candidates.slice(index, index + limit));
  }
  return batches;
}

const TRANSIENT_TOOL_ERROR_PATTERN =
  /\b(?:timed out|timeout|ENOENT|EACCES|EPERM|ENOSPC|EMFILE|EAGAIN|ECONNRESET|ETIMEDOUT)\b|spawn .*(?:ENOENT|EACCES|EPERM)/i;

function isInfrastructureFailureCheck(
  check: Pick<SanitizedRecordingHealthCheck, "id" | "outcome" | "reason">
): boolean {
  if (check.outcome !== "fail") return false;
  const id = sanitizeRecordingHealthCheckId(check.id);
  const reason = check.reason;
  switch (id) {
    case "b2_object_exists":
      return /B2 HEAD failed/i.test(reason);
    case "playback_signed_url":
      return /signed playback URL failed/i.test(reason);
    case "playback_range":
      return /range request failed/i.test(reason);
    case "temp_copy_download":
      return (
        /createTempDir failed/i.test(reason) ||
        (/temporary copy download failed/i.test(reason) &&
          (/(?:timed out|HTTP 5\d\d|network|fetch failed|ECONN|ETIMEDOUT)/i.test(
            reason
          ) ||
            TRANSIENT_TOOL_ERROR_PATTERN.test(reason)))
      );
    case "ffprobe_container":
      // Broken/corrupt media (e.g. "moov atom not found") is a content
      // failure, not a tooling outage. Only timeout/spawn/tool errors count.
      return (
        /FFprobe failed/i.test(reason) &&
        TRANSIENT_TOOL_ERROR_PATTERN.test(reason)
      );
    case "decode_samples":
    case "audio_silence":
    case "audio_clipping":
    case "video_black":
    case "video_frozen":
      return (
        /(?:analysis|decode) failed|decode failed at/i.test(reason) &&
        TRANSIENT_TOOL_ERROR_PATTERN.test(reason)
      );
    case "temp_cleanup":
      return /cleanup failed/i.test(reason);
    case "task_execution":
      return true;
    default:
      return false;
  }
}

export function isRecordingHealthInfrastructureFailure(result: {
  checks: Array<Pick<SanitizedRecordingHealthCheck, "id" | "outcome" | "reason">>;
}): boolean {
  return result.checks.some(isInfrastructureFailureCheck);
}

export function shouldRetryRecordingHealthResult(input: {
  result: Pick<RecordingHealthResult, "checks">;
  attemptNumber: number;
  maxAttempts: number;
}): boolean {
  if (!finitePositive(input.attemptNumber) || !finitePositive(input.maxAttempts)) {
    return false;
  }
  if (input.attemptNumber >= input.maxAttempts) return false;
  return input.result.checks.some(isInfrastructureFailureCheck);
}

/**
 * Retry the digest task only for transient delivery failures. Missing webhook
 * configuration, disabled/skipped runs, deduped sends, and non-retryable HTTP
 * responses finish without retrying; successful sends keep their daily dedupe.
 */
export function shouldRetryRecordingHealthDigestDelivery(input: {
  digest: {
    attempted: boolean;
    delivered: boolean;
    deliveryError?: string;
  };
}): boolean {
  if (!input.digest.attempted || input.digest.delivered) return false;
  const error = input.digest.deliveryError ?? "";
  return (
    error === "" ||
    error === "timeout" ||
    error === "network_error" ||
    error === "http_429" ||
    /^http_5\d\d$/.test(error)
  );
}

/**
 * Legacy env-gated Resend failure email (manual task only; scheduled path
 * disables it). Run only after retry decisions finish so temporary failures
 * never send intermediate/premature emails, and a later passing attempt never
 * emails at all.
 */
export async function applyRecordingHealthLegacyFailureAlert(input: {
  result: RecordingHealthResult;
  sendFailureAlert: (
    alert: RecordingHealthFailureAlert
  ) => Promise<HealthAlertResult>;
}): Promise<RecordingHealthResult> {
  if (input.result.status !== "fail" || input.result.failures.length === 0) {
    return input.result;
  }
  try {
    const status = await input.sendFailureAlert({
      sessionId: input.result.sessionId,
      failedChecks: input.result.failures.map((check) => ({ ...check })),
      warningCount: input.result.warnings.length,
      checkedAt: input.result.checkedAt,
    });
    return {
      ...input.result,
      alert: { attempted: true, status },
    };
  } catch (error) {
    return {
      ...input.result,
      alert: {
        attempted: true,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export function failureSignatureForRecordingHealth(result: {
  checks: Array<Pick<SanitizedRecordingHealthCheck, "id" | "outcome">>;
}): string {
  const failed = Array.from(
    new Set(
      result.checks
        .filter((check) => check.outcome === "fail")
        .map((check) => sanitizeRecordingHealthCheckId(check.id))
    )
  ).sort();
  return failed.length > 0 ? failed.join("+") : "unknown";
}

export type RecordingHealthCircuitBreakerInput = {
  processedCount: number;
  consecutiveInfrastructureFailures: number;
  infraFailureCountsBySignature: ReadonlyMap<string, number> | Record<string, number>;
  lastInfraSignature?: string | null;
  driftDetected?: boolean;
};

export type RecordingHealthCircuitBreakerDecision = {
  triggered: boolean;
  reason:
    | null
    | "drift"
    | "consecutive_infrastructure_failures"
    | "infrastructure_failure_ratio";
  signature: string | null;
};

export function evaluateRecordingHealthCircuitBreaker(
  input: RecordingHealthCircuitBreakerInput
): RecordingHealthCircuitBreakerDecision {
  if (input.driftDetected === true) {
    return { triggered: true, reason: "drift", signature: null };
  }
  if (input.consecutiveInfrastructureFailures >= 3) {
    return {
      triggered: true,
      reason: "consecutive_infrastructure_failures",
      signature: input.lastInfraSignature ?? null,
    };
  }
  if (input.processedCount >= 4) {
    const entries =
      input.infraFailureCountsBySignature instanceof Map
        ? Array.from(input.infraFailureCountsBySignature.entries())
        : Object.entries(input.infraFailureCountsBySignature);
    for (const [signature, count] of entries) {
      if (count > 0 && count / input.processedCount > 0.25) {
        return {
          triggered: true,
          reason: "infrastructure_failure_ratio",
          signature,
        };
      }
    }
  }
  return { triggered: false, reason: null, signature: null };
}

function sanitizeChecks(
  checks: readonly HealthCheckResult[],
  extraSensitiveValues: readonly string[]
): SanitizedRecordingHealthCheck[] {
  return checks.map((check) => ({
    id: sanitizeRecordingHealthCheckId(check.id),
    outcome: check.outcome,
    reason: sanitizeRecordingHealthText(
      check.reason,
      300,
      extraSensitiveValues
    ),
  }));
}

export function sanitizeRecordingHealthResultForStorage(input: {
  result: RecordingHealthResult;
  candidate: Pick<RecordingHealthCandidate, "recordingKeyHash">;
  path: RecordingHealthSweepPath;
  now: number;
  deploymentVersion?: string;
}): SanitizedRecordingHealthResultInput {
  const { result } = input;
  if (!isRecordingHealthKeyHash(input.candidate.recordingKeyHash)) {
    throw new Error("Invalid recording key hash");
  }
  const sessionIdRef = buildRecordingHealthSessionRef(result.sessionId);
  const checks = sanitizeChecks(result.checks, [result.sessionId]);
  if (checks.length === 0) {
    throw new Error("Recording health result has no checks to store");
  }
  const sanitizedStatus: RecordingHealthStatus = checks.some(
    (check) => check.outcome === "fail"
  )
    ? "fail"
    : checks.some((check) => check.outcome === "warn")
      ? "warn"
      : "pass";
  if (sanitizedStatus !== result.status) {
    throw new Error("Recording health result status does not match checks");
  }
  const checkedAt = finitePositive(result.checkedAt) ? result.checkedAt : input.now;
  const deploymentVersion = input.deploymentVersion
    ? sanitizeRecordingHealthText(input.deploymentVersion, 120) || undefined
    : undefined;
  return {
    sessionIdRef,
    recordingKeyHash: input.candidate.recordingKeyHash,
    sweepPath: input.path,
    idempotencyKey: buildRecordingHealthIdempotencyKey({
      now: input.now,
      recordingKeyHash: input.candidate.recordingKeyHash,
    }),
    status: sanitizedStatus,
    checks,
    checkedAt,
    infrastructureFailure: isRecordingHealthInfrastructureFailure({ checks }),
    ...(deploymentVersion ? { deploymentVersion } : {}),
  };
}

function createSyntheticExecutionFailureResult(input: {
  sessionId: string;
  now: number;
  error: string;
}): RecordingHealthResult {
  const reason = sanitizeRecordingHealthText(
    input.error || "Recording health check task failed",
    300
  );
  const failedCheck: HealthCheckResult = {
    id: "task_execution",
    outcome: "fail",
    reason,
  };
  return {
    sessionId: input.sessionId,
    status: "fail",
    checkedAt: input.now,
    checks: [failedCheck],
    failures: [failedCheck],
    warnings: [],
    alert: { attempted: false, status: "not_needed" },
  };
}

export type RecordingHealthSweepBatchOutcome = {
  candidate: RecordingHealthCandidate;
  result?: RecordingHealthResult;
  error?: string;
};

export type RecordingHealthSweepDeps = {
  path: RecordingHealthSweepPath;
  now: number;
  dryRun?: boolean;
  fetchCandidates: (args: {
    now: number;
  }) => Promise<RecordingHealthCandidateResponse>;
  fetchDayContext: (args: {
    now: number;
  }) => Promise<RecordingHealthDayContext>;
  runBatch: (
    candidates: RecordingHealthCandidate[]
  ) => Promise<RecordingHealthSweepBatchOutcome[]>;
  persistResult: (
    result: SanitizedRecordingHealthResultInput
  ) => Promise<{ inserted: boolean; id?: string }>;
  deploymentVersion?: string;
  log?: HealthLogger;
  /** Stable selection preserved across retries of the same sweep task run. */
  resumeKeyHashes?: readonly string[];
  /** Persist the selected key hashes before processing so retries stay bounded. */
  onSelectionPlanned?: (recordingKeyHashes: string[]) => Promise<void> | void;
};

export type SafeRecordingHealthCandidateSummary = {
  sessionIdRef: string;
  recordingKeyHash: string;
  readyAt: number;
  recordingDurationSeconds: number;
  recordingExpiresAt: number | null;
};

function safeCandidateSummary(
  candidate: RecordingHealthCandidate
): SafeRecordingHealthCandidateSummary {
  return {
    sessionIdRef: candidate.sessionIdRef,
    recordingKeyHash: candidate.recordingKeyHash,
    readyAt: candidate.readyAt,
    recordingDurationSeconds: candidate.recordingDurationSeconds,
    recordingExpiresAt: candidate.recordingExpiresAt,
  };
}

export type RecordingHealthSweepSummary = {
  path: RecordingHealthSweepPath;
  day: string;
  now: number;
  dryRun: boolean;
  candidateResponse: {
    generatedAt: number;
    backfillDays: number;
    backfillWindowMs: number;
    totalCandidatesReturned: number;
    excluded: RecordingHealthCandidateExclusions;
    truncated: boolean;
    expiryHandling: string;
  };
  dailyContext: {
    dailyCheckCount: number;
    existingIdempotencyKeyCount: number;
    previouslyCheckedKeyHashCount: number;
    previouslyCheckedHistoryTruncated: boolean;
    maxPerDay: number;
    remainingDaily: number;
  };
  plan: {
    maxConcurrent: number;
    maxPerSweep: number;
    maxPerDay: number;
    cap: number;
    selectedCount: number;
    deferredCount: number;
    skippedAlreadyCheckedToday: number;
    skippedNotNew: number;
    dailyCapReached: boolean;
    sweepCapReached: boolean;
    neverCheckedSelected: number;
    previouslyCheckedSelected: number;
    selected: SafeRecordingHealthCandidateSummary[];
  };
  processedCount: number;
  persistedCount: number;
  duplicatePersistCount: number;
  statusCounts: { pass: number; warn: number; fail: number };
  circuitBreaker: {
    triggered: boolean;
    reason:
      | null
      | "drift"
      | "consecutive_infrastructure_failures"
      | "infrastructure_failure_ratio";
    signature: string | null;
    consecutiveInfrastructureFailures: number;
    processedCount: number;
    remainingCount: number;
  };
  results: Array<{
    sessionIdRef: string;
    recordingKeyHash: string;
    status: RecordingHealthStatus;
    idempotencyKey: string;
    persisted: boolean;
  }>;
};

/**
 * Bounded orchestrator core used by both new-recording and daily-catchup
 * Trigger tasks. New recordings are prioritized by planner sorting; batches are
 * at most 2 concurrent; systematic infra failures stop remaining batches; all
 * persisted fields are sanitized; dry-run performs selection only (no checks,
 * no persistence, no external sends).
 */
export async function runRecordingHealthSweep(
  deps: RecordingHealthSweepDeps
): Promise<RecordingHealthSweepSummary> {
  if (!finitePositive(deps.now)) {
    throw new Error("now must be a positive finite timestamp");
  }
  if (deps.path !== "new" && deps.path !== "catchup") {
    throw new Error("Invalid recording health sweep path");
  }
  const day = utcDayForRecordingHealth(deps.now);
  const candidateResponse = await deps.fetchCandidates({ now: deps.now });
  const dayContext = await deps.fetchDayContext({ now: deps.now });
  const resumeSet =
    deps.resumeKeyHashes && deps.resumeKeyHashes.length > 0
      ? new Set(deps.resumeKeyHashes)
      : null;
  const plannedCandidates = resumeSet
    ? candidateResponse.candidates.filter((candidate) =>
        resumeSet.has(candidate.recordingKeyHash)
      )
    : candidateResponse.candidates;
  const plan = planRecordingHealthSweep({
    path: deps.path,
    candidates: plannedCandidates,
    now: deps.now,
    dailyCheckCount: dayContext.dailyCheckCount,
    existingIdempotencyKeys: dayContext.checkedIdempotencyKeys,
    previouslyCheckedKeyHashes: dayContext.previouslyCheckedKeyHashes,
  });

  const summary: RecordingHealthSweepSummary = {
    path: deps.path,
    day,
    now: deps.now,
    dryRun: deps.dryRun === true,
    candidateResponse: {
      generatedAt: candidateResponse.generatedAt,
      backfillDays: candidateResponse.backfillDays,
      backfillWindowMs: candidateResponse.backfillWindowMs,
      totalCandidatesReturned: candidateResponse.candidates.length,
      excluded: candidateResponse.excluded,
      truncated: candidateResponse.truncated,
      expiryHandling: candidateResponse.expiryHandling,
    },
    dailyContext: {
      dailyCheckCount: dayContext.dailyCheckCount,
      existingIdempotencyKeyCount: dayContext.checkedIdempotencyKeys.length,
      previouslyCheckedKeyHashCount:
        dayContext.previouslyCheckedKeyHashes.length,
      previouslyCheckedHistoryTruncated: dayContext.historyTruncated,
      maxPerDay: plan.maxPerDay,
      remainingDaily: plan.remainingDaily,
    },
    plan: {
      maxConcurrent: RECORDING_HEALTH_MAX_CONCURRENT,
      maxPerSweep: plan.maxPerSweep,
      maxPerDay: plan.maxPerDay,
      cap: plan.cap,
      selectedCount: plan.selected.length,
      deferredCount: plan.deferred.length,
      skippedAlreadyCheckedToday: plan.skippedAlreadyCheckedToday,
      skippedNotNew: plan.skippedNotNew,
      dailyCapReached: plan.dailyCapReached,
      sweepCapReached: plan.sweepCapReached,
      neverCheckedSelected: plan.neverCheckedSelected,
      previouslyCheckedSelected: plan.previouslyCheckedSelected,
      selected: plan.selected.map(safeCandidateSummary),
    },
    processedCount: 0,
    persistedCount: 0,
    duplicatePersistCount: 0,
    statusCounts: { pass: 0, warn: 0, fail: 0 },
    circuitBreaker: {
      triggered: false,
      reason: null,
      signature: null,
      consecutiveInfrastructureFailures: 0,
      processedCount: 0,
      remainingCount: plan.selected.length,
    },
    results: [],
  };

  if (deps.dryRun === true) {
    deps.log?.info("Recording health sweep dry-run planned", {
      path: deps.path,
      day,
      selected: plan.selected.length,
      deferred: plan.deferred.length,
      neverCheckedSelected: plan.neverCheckedSelected,
      previouslyCheckedSelected: plan.previouslyCheckedSelected,
      skippedAlreadyCheckedToday: plan.skippedAlreadyCheckedToday,
      skippedNotNew: plan.skippedNotNew,
      dailyCapReached: plan.dailyCapReached,
    });
    return summary;
  }

  if (plan.selected.length > 0) {
    await deps.onSelectionPlanned?.(
      plan.selected.map((candidate) => candidate.recordingKeyHash)
    );
  }

  let processedCount = 0;
  let consecutiveInfrastructureFailures = 0;
  let lastInfraSignature: string | null = null;
  const infraFailureCounts = new Map<string, number>();
  let breakerStop = false;

  for (const batch of chunkRecordingHealthCandidates(plan.selected)) {
    if (breakerStop) break;
    const rawOutcomes = await deps.runBatch(batch);
    for (let index = 0; index < batch.length; index += 1) {
      const candidate = batch[index];
      const rawOutcome = rawOutcomes[index];
      const result = rawOutcome?.result
        ? rawOutcome.result
        : createSyntheticExecutionFailureResult({
            sessionId: candidate.sessionId,
            now: deps.now,
            error:
              rawOutcome?.error ??
              "Recording health check task failed without a result",
          });
      const sanitized = sanitizeRecordingHealthResultForStorage({
        result,
        candidate,
        path: deps.path,
        now: deps.now,
        deploymentVersion: deps.deploymentVersion,
      });
      const persisted = await deps.persistResult(sanitized);
      if (persisted.inserted) summary.persistedCount += 1;
      else summary.duplicatePersistCount += 1;
      summary.statusCounts[sanitized.status] += 1;
      processedCount += 1;
      summary.processedCount = processedCount;
      summary.results.push({
        sessionIdRef: sanitized.sessionIdRef,
        recordingKeyHash: sanitized.recordingKeyHash,
        status: sanitized.status,
        idempotencyKey: sanitized.idempotencyKey,
        persisted: persisted.inserted,
      });

      if (sanitized.infrastructureFailure) {
        consecutiveInfrastructureFailures += 1;
        const signature = failureSignatureForRecordingHealth({
          checks: sanitized.checks,
        });
        lastInfraSignature = signature;
        infraFailureCounts.set(
          signature,
          (infraFailureCounts.get(signature) ?? 0) + 1
        );
      } else {
        consecutiveInfrastructureFailures = 0;
      }

      const decision = evaluateRecordingHealthCircuitBreaker({
        processedCount,
        consecutiveInfrastructureFailures,
        infraFailureCountsBySignature: infraFailureCounts,
        lastInfraSignature,
      });
      if (decision.triggered && !summary.circuitBreaker.triggered) {
        summary.circuitBreaker = {
          triggered: true,
          reason: decision.reason,
          signature: decision.signature,
          consecutiveInfrastructureFailures,
          processedCount,
          remainingCount: plan.selected.length - processedCount,
        };
        breakerStop = true;
      }
    }
    if (summary.circuitBreaker.triggered) {
      summary.circuitBreaker.remainingCount =
        plan.selected.length - summary.processedCount;
      breakerStop = true;
    }
  }

  if (summary.circuitBreaker.triggered) {
    deps.log?.error("Recording health sweep circuit breaker triggered", {
      path: deps.path,
      day,
      reason: summary.circuitBreaker.reason,
      signature: summary.circuitBreaker.signature,
      consecutiveInfrastructureFailures:
        summary.circuitBreaker.consecutiveInfrastructureFailures,
      processedCount: summary.circuitBreaker.processedCount,
      remainingCount: summary.circuitBreaker.remainingCount,
    });
  } else {
    deps.log?.info("Recording health sweep completed", {
      path: deps.path,
      day,
      processed: summary.processedCount,
      statusCounts: summary.statusCounts,
      persisted: summary.persistedCount,
      duplicates: summary.duplicatePersistCount,
    });
  }

  return summary;
}
