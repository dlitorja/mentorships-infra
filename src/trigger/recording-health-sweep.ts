import { concurrencyLimit, logger, metadata, schedules } from "@trigger.dev/sdk";
import {
  recordingHealthCheck,
  type RecordingHealthPayload,
} from "./recording-health-check";
import {
  fetchRecordingHealthCandidates,
  fetchRecordingHealthDayContext,
  persistRecordingHealthResult,
} from "./lib/recording-health-convex-client";
import {
  buildRecordingHealthIdempotencyKey,
  isRecordingHealthKeyHash,
  normalizeRecordingHealthSweepTaskPayload,
  RECORDING_HEALTH_CHECK_RETRY,
  RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER,
  RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER,
  runRecordingHealthSweep,
  sanitizeRecordingHealthText,
  type RecordingHealthSweepPath,
  type RecordingHealthSweepSummary,
  type RecordingHealthSweepTaskPayload,
} from "./lib/recording-health-scheduling";

export type { RecordingHealthSweepTaskPayload } from "./lib/recording-health-scheduling";

/**
 * Tech Queue #52 — hybrid scheduling entrypoints (approved decisions D1/D2):
 *   - `recording-health-new-sweep`: prioritizes newly ready recordings.
 *   - `recording-health-daily-catchup`: daily UTC catchup over the 30-day
 *     backfill window (placeholder 04:15 UTC / `15 4 * * *`; exact prod UTC
 *     minute requires coordinator/ops confirmation before any schedule is
 *     explicitly created).
 *
 * These are `schedules.task(...)` definitions with NO declarative `cron`
 * property, so Trigger marks them schedulable and the runtime Schedules API can
 * attach the three separately approved imperative schedules, while a deploy
 * never creates or changes a live Trigger schedule. Schedule creation or
 * activation remains a separate explicit approval.
 *
 * Safety/concurrency:
 *   - shared named concurrency limit total=1 prevents new/catchup sweeps from
 *     racing the daily cap or per-candidate idempotency keys;
 *   - child checks run in batches of at most 2 and the child task itself is
 *     capped at total=2 (`RECORDING_HEALTH_CHECK_CONCURRENCY`);
 *   - every child result is sanitized before persistence (180-day retention in
 *     Convex); raw recording keys never enter child payloads/outputs/logs;
 *   - no student/instructor notifications; no hiding/removal of recordings;
 *   - `dryRun: true` only reads candidate/day-context metadata and returns the
 *     planned selection (no media checks, persistence, or external sends).
 */

const recordingHealthSweepLimit = concurrencyLimit({
  name: "recording-health-sweep",
  total: 1,
});

const SWEEP_SELECTION_METADATA_KEY = "recordingHealthSweepSelection";

function readRememberedSweepSelection(): string[] | undefined {
  const raw = metadata.get(SWEEP_SELECTION_METADATA_KEY);
  if (!Array.isArray(raw)) return undefined;
  const hashes: string[] = raw.filter(
    (value): value is string =>
      typeof value === "string" && isRecordingHealthKeyHash(value)
  );
  return hashes.length > 0 ? hashes : undefined;
}

function formatChildError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Recording health check child run failed";
}

async function runSweep(
  path: RecordingHealthSweepPath,
  payload: RecordingHealthSweepTaskPayload
): Promise<RecordingHealthSweepSummary> {
  const now = payload.now ?? Date.now();
  if (!Number.isFinite(now) || now <= 0) {
    throw new Error("now must be a positive finite timestamp");
  }
  logger.info("Starting recording health sweep", {
    path,
    now,
    dryRun: payload.dryRun === true,
  });

  const summary = await runRecordingHealthSweep({
    path,
    now,
    dryRun: payload.dryRun === true,
    resumeKeyHashes:
      payload.dryRun === true ? undefined : readRememberedSweepSelection(),
    onSelectionPlanned: async (recordingKeyHashes) => {
      metadata.set(SWEEP_SELECTION_METADATA_KEY, recordingKeyHashes);
      await metadata.flush();
    },
    fetchCandidates: ({ now: sweepNow }) =>
      fetchRecordingHealthCandidates({ now: sweepNow }),
    fetchDayContext: ({ now: sweepNow }) =>
      fetchRecordingHealthDayContext({ now: sweepNow }),
    runBatch: async (candidates) => {
      const batchResult = await recordingHealthCheck.batchTriggerAndWait(
        candidates.map((candidate) => {
          const idempotencyKey = buildRecordingHealthIdempotencyKey({
            now,
            recordingKeyHash: candidate.recordingKeyHash,
          });
          return {
            payload: {
              sessionId: candidate.sessionId,
              metadataSource: "read_only_metadata" as const,
              disableLegacyFailureAlert: true,
              now,
            } satisfies RecordingHealthPayload,
            options: {
              idempotencyKey: `rh-child:${idempotencyKey}`,
              tags: [`recording-health-sweep:${path}`],
            },
          };
        })
      );
      return candidates.map((candidate, index) => {
        const childRun = batchResult.runs[index];
        if (!childRun) {
          return {
            candidate,
            error: "Missing child recording-health-check batch result",
          };
        }
        if (childRun.ok) {
          return { candidate, result: childRun.output };
        }
        return {
          candidate,
          error: sanitizeRecordingHealthText(
            formatChildError(childRun.error),
            300
          ),
        };
      });
    },
    persistResult: (result) => persistRecordingHealthResult(result),
    deploymentVersion:
      process.env.TRIGGER_DEPLOYMENT_ID ??
      process.env.TRIGGER_VERSION ??
      undefined,
    log: logger,
  });

  logger.info("Recording health sweep finished", {
    path,
    day: summary.day,
    dryRun: summary.dryRun,
    selected: summary.plan.selectedCount,
    processed: summary.processedCount,
    persisted: summary.persistedCount,
    duplicates: summary.duplicatePersistCount,
    statusCounts: summary.statusCounts,
    circuitBreakerTriggered: summary.circuitBreaker.triggered,
    circuitBreakerReason: summary.circuitBreaker.reason,
  });
  return summary;
}

export const recordingHealthNewSweep = schedules.task({
  id: "recording-health-new-sweep",
  retry: RECORDING_HEALTH_CHECK_RETRY,
  concurrency: recordingHealthSweepLimit,
  maxDuration: 3600,
  run: async (payload): Promise<RecordingHealthSweepSummary> =>
    runSweep("new", normalizeRecordingHealthSweepTaskPayload(payload)),
});

export const recordingHealthDailyCatchup = schedules.task({
  id: "recording-health-daily-catchup",
  retry: RECORDING_HEALTH_CHECK_RETRY,
  concurrency: recordingHealthSweepLimit,
  maxDuration: 3600,
  run: async (payload): Promise<RecordingHealthSweepSummary> =>
    runSweep("catchup", normalizeRecordingHealthSweepTaskPayload(payload)),
});

/**
 * Reference constants exported only for docs/report/tests; they are NOT
 * registered as a live cron anywhere in this module.
 */
export const RECORDING_HEALTH_SCHEDULE_PLACEHOLDERS = {
  dailyCatchupUtc: RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER,
  dailyCatchupCron: RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER,
  scheduleCreated: false,
} as const;
