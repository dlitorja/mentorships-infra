import { logger, schedules } from "@trigger.dev/sdk";
import {
  triggerRecordingHealthDigestRun,
  type RecordingHealthDigestRunResponse,
} from "./lib/recording-health-convex-client";
import {
  RECORDING_HEALTH_CHECK_RETRY,
  shouldRetryRecordingHealthDigestDelivery,
} from "./lib/recording-health-scheduling";

/**
 * Tech Queue #52 — ops-only digest task declared with `schedules.task(...)`
 * and NO declarative `cron`, so Trigger marks it schedulable for the separately
 * approved runtime Schedules API while a deploy creates no live schedule.
 *
 * The Convex action behind `/recording-health/digest/run` owns all rollout
 * gating:
 *   - default off/fail-closed (`RECORDING_HEALTH_DIGEST_ENABLED` and
 *     `RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED` must be exact "true");
 *   - warnings are digest-only;
 *   - hard failures are held from Discord until 7 full days after the
 *     persisted server-side shadow start;
 *   - no Resend/email path for #52; ops Discord uses existing
 *     `ALERT_WEBHOOK_URL` via the `opsAlerts` record/dedupe/deliver pattern;
 *   - no hide/remove/student/instructor notifications.
 */
export const recordingHealthDigest = schedules.task({
  id: "recording-health-digest",
  retry: RECORDING_HEALTH_CHECK_RETRY,
  concurrency: { total: 1 },
  maxDuration: 300,
  run: async (): Promise<RecordingHealthDigestRunResponse> => {
    logger.info("Starting recording health ops digest run");
    const result = await triggerRecordingHealthDigestRun();
    logger.info("Recording health ops digest run finished", {
      skipped: result.skipped,
      counts: result.counts,
      digestDelivered: result.digest.delivered,
      hardFailureGate: result.hardFailureGate,
      hardFailuresSent: result.hardFailures.sent,
      hardFailuresHeldDuringShadow: result.hardFailures.heldDuringShadow,
    });
    if (shouldRetryRecordingHealthDigestDelivery(result)) {
      throw new Error(
        `Recording health digest delivery failed (${result.digest.deliveryError ?? "unknown"}); retrying`
      );
    }
    return result;
  },
});
