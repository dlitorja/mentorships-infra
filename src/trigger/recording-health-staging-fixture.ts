import { logger, task } from "@trigger.dev/sdk";
import {
  runRecordingHealthStagingFixture,
  summarizeStorageError,
  type StagingFixturePayload,
  type StagingFixtureResult,
} from "./lib/recording-health-staging-fixture";
import { createStagingFixtureStorage } from "./lib/recording-health-staging-fixture-adapter";

/**
 * Manual-only staging synthetic-fixture helper for Tech Queue #52 B1 steps 6–7.
 *
 * Intentionally NOT scheduled/cron and staging-only guarded: every action
 * requires `RECORDINGS_BUCKET_NAME === "mentorship-staging-workspace-storage"`
 * and keys/prefixes under `recordings/recording-health-b1-*`. It uses the
 * staging runtime's own secret-store recording credentials through the storage
 * adapter; no credentials, signed URLs, or secrets are accepted or returned.
 * No production path, no Convex writes, and no alert sending.
 */
export const recordingHealthStagingFixture = task({
  id: "recording-health-staging-fixture",
  retry: {
    maxAttempts: 1,
  },
  maxDuration: 300,
  run: async (payload: StagingFixturePayload): Promise<StagingFixtureResult> => {
    logger.info("Starting recording health staging fixture helper", {
      action: payload.action,
    });
    try {
      const result = await runRecordingHealthStagingFixture(payload, {
        env: process.env,
        storage: createStagingFixtureStorage(),
      });
      logger.info("Recording health staging fixture helper finished", {
        action: result.action,
        ok: result.ok,
        bucket: result.bucket,
        bucketGuard: result.bucketGuard,
        prefix: result.prefix,
      });
      return result;
    } catch (error) {
      const safeMessage =
        error instanceof Error &&
        /guard failed|Synthetic fixture|Unsupported staging/.test(error.message)
          ? error.message
          : summarizeStorageError(error);
      logger.error("Recording health staging fixture helper failed", {
        action: payload.action,
        error: safeMessage,
      });
      throw new Error(safeMessage);
    }
  },
});
