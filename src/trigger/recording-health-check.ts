import { logger, task } from "@trigger.dev/sdk";
import { runRecordingHealthCheck, type RecordingHealthResult } from "./lib/recording-health";
import {
  createEnvGatedFailureAlertSender,
  createRecordingHealthRuntimeDeps,
} from "./lib/recording-health-adapters";
import { fetchRecordingHealthSessionMetadata } from "./lib/recording-health-convex-client";
import {
  RECORDING_HEALTH_CHECK_CONCURRENCY,
  RECORDING_HEALTH_CHECK_RETRY,
  applyRecordingHealthLegacyFailureAlert,
  shouldRetryRecordingHealthResult,
  shouldUseLegacyFailureAlertSender,
  type RecordingHealthMetadataSource,
} from "./lib/recording-health-scheduling";

export type RecordingHealthPayload = {
  sessionId: string;
  recordingUrl?: string;
  recordingTransferStatus?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: string;
  recordingDailyCleanupUpdatedAt?: number;
  /** Optional clock override for deterministic tests/replays; defaults to now. */
  now?: number;
  /**
   * `"read_only_metadata"` (used by the approved scheduled/hybrid orchestrator)
   * fetches metadata from the internal authenticated read-only Convex query by
   * sessionId in process memory, so raw recording keys never enter a Trigger
   * child payload, log, or stored result. The default `"payload"` preserves the
   * existing manual task behavior.
   */
  metadataSource?: RecordingHealthMetadataSource;
  /**
   * Scheduled/orchestrated runs set this true to keep the legacy env-gated
   * Resend failure sender completely inert; Discord hard failures are handled
   * only by the separately gated ops digest path after the 7-day shadow.
   */
  disableLegacyFailureAlert?: boolean;
};

/**
 * B2 recording health check task (Tech Queue #52).
 *
 * No cron/schedule is declared here: schedule creation requires separate
 * explicit approval. The task is invoked manually or by the new bounded
 * orchestrator tasks (`recording-health-new-sweep` / daily catchup).
 *
 * - Transient retry is 3 attempts with factor-2 backoff (min 1s / max 10s).
 * - Task concurrency is capped at 2 (`RECORDING_HEALTH_CHECK_CONCURRENCY`).
 * - Scheduled/orchestrated runs use read-only metadata lookup and disable the
 *   legacy env-gated Resend sender; no student/instructor notifications.
 * - Temp files are removed in finally; cleanup failure becomes a failed check.
 */
export const recordingHealthCheck = task({
  id: "recording-health-check",
  retry: RECORDING_HEALTH_CHECK_RETRY,
  concurrency: RECORDING_HEALTH_CHECK_CONCURRENCY,
  maxDuration: 3600,
  run: async (
    payload: RecordingHealthPayload,
    { ctx }
  ): Promise<RecordingHealthResult> => {
    const metadataSource = payload.metadataSource ?? "payload";
    logger.info("Starting recording health check", {
      sessionId: payload.sessionId,
      metadataSource,
    });

    let recordingUrl = payload.recordingUrl;
    let recordingTransferStatus = payload.recordingTransferStatus;
    let recordingExpiresAt = payload.recordingExpiresAt;
    let recordingDurationSeconds = payload.recordingDurationSeconds;
    let recordingDailyCleanupStatus = payload.recordingDailyCleanupStatus;
    let recordingDailyCleanupUpdatedAt = payload.recordingDailyCleanupUpdatedAt;

    if (metadataSource === "read_only_metadata") {
      const fetched = await fetchRecordingHealthSessionMetadata({
        sessionId: payload.sessionId,
      });
      if (fetched.sessionId !== payload.sessionId) {
        throw new Error("Recording health session metadata mismatch");
      }
      recordingUrl = fetched.recordingUrl;
      recordingTransferStatus = fetched.recordingTransferStatus;
      recordingExpiresAt = fetched.recordingExpiresAt;
      recordingDurationSeconds = fetched.recordingDurationSeconds;
      recordingDailyCleanupStatus = fetched.recordingDailyCleanupStatus;
      recordingDailyCleanupUpdatedAt = fetched.recordingDailyCleanupUpdatedAt;
    }

    let result = await runRecordingHealthCheck(
      {
        sessionId: payload.sessionId,
        recordingUrl,
        recordingTransferStatus,
        recordingExpiresAt,
        recordingDurationSeconds,
        recordingDailyCleanupStatus,
        recordingDailyCleanupUpdatedAt,
        now: payload.now ?? Date.now(),
      },
      createRecordingHealthRuntimeDeps({
        // Legacy email sender is invoked only after retry decisions below.
        sendFailureAlert: undefined,
        log: logger,
      })
    );
    const attemptNumber = ctx.attempt.number;
    const maxAttempts =
      ctx.run.maxAttempts ?? RECORDING_HEALTH_CHECK_RETRY.maxAttempts;
    if (
      shouldRetryRecordingHealthResult({
        result,
        attemptNumber,
        maxAttempts,
      })
    ) {
      // Throwing hands control back to the platform retry policy
      // (maxAttempts 3 with factor-2/1s-10s backoff). Broken-media/content
      // failures are returned normally and are not retried.
      logger.warn("Recording health check transient infrastructure failure; retrying", {
        sessionId: payload.sessionId,
        status: result.status,
        failedChecks: result.failures.length,
        attemptNumber,
        maxAttempts,
      });
      throw new Error(
        "Recording health check transient infrastructure failure; retrying"
      );
    }
    if (shouldUseLegacyFailureAlertSender(payload)) {
      result = await applyRecordingHealthLegacyFailureAlert({
        result,
        sendFailureAlert: createEnvGatedFailureAlertSender(),
      });
    }
    logger.info("Recording health check finished", {
      sessionId: payload.sessionId,
      status: result.status,
      failedChecks: result.failures.length,
      warnings: result.warnings.length,
      alertStatus: result.alert.status,
      attemptNumber,
    });
    return result;
  },
});
