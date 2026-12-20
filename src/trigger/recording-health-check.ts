import { logger, task } from "@trigger.dev/sdk";
import { runRecordingHealthCheck, type RecordingHealthResult } from "./lib/recording-health";
import {
  createEnvGatedFailureAlertSender,
  createRecordingHealthRuntimeDeps,
} from "./lib/recording-health-adapters";

type RecordingHealthPayload = {
  sessionId: string;
  recordingUrl?: string;
  recordingTransferStatus?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: string;
  recordingDailyCleanupUpdatedAt?: number;
  /** Optional clock override for deterministic tests/replays; defaults to now. */
  now?: number;
};

/**
 * Manual-only B2 recording health check (Tech Queue #52).
 *
 * Intentionally NOT a scheduled/cron task: shadow/staging wiring and failure
 * notifications require separate approval. There are no Convex/B2 writes.
 * The failure alert path is called only when the health result has failed
 * checks, and `createEnvGatedFailureAlertSender` stays "skipped" unless
 * `RECORDING_HEALTH_ALERTS_ENABLED=true` plus
 * `RECORDING_HEALTH_ALERT_EMAIL` (and Resend env) are explicitly configured.
 *
 * Temporary downloaded media is created under the OS temp dir and removed in
 * the runner's finally/cleanup path; cleanup failure becomes a failed check.
 */
export const recordingHealthCheck = task({
  id: "recording-health-check",
  retry: {
    maxAttempts: 2,
    factor: 2,
    minTimeoutInMs: 1_000,
    maxTimeoutInMs: 10_000,
    randomize: true,
  },
  maxDuration: 3600,
  run: async (payload: RecordingHealthPayload): Promise<RecordingHealthResult> => {
    logger.info("Starting recording health check", {
      sessionId: payload.sessionId,
    });
    const result = await runRecordingHealthCheck(
      {
        sessionId: payload.sessionId,
        recordingUrl: payload.recordingUrl,
        recordingTransferStatus: payload.recordingTransferStatus,
        recordingExpiresAt: payload.recordingExpiresAt,
        recordingDurationSeconds: payload.recordingDurationSeconds,
        recordingDailyCleanupStatus: payload.recordingDailyCleanupStatus,
        recordingDailyCleanupUpdatedAt:
          payload.recordingDailyCleanupUpdatedAt,
        now: payload.now ?? Date.now(),
      },
      createRecordingHealthRuntimeDeps({
        sendFailureAlert: createEnvGatedFailureAlertSender(),
        log: logger,
      })
    );
    logger.info("Recording health check finished", {
      sessionId: payload.sessionId,
      status: result.status,
      failedChecks: result.failures.length,
      warnings: result.warnings.length,
      alertStatus: result.alert.status,
    });
    return result;
  },
});
