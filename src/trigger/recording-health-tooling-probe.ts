import { logger, task } from "@trigger.dev/sdk";
import {
  createToolingCommandRunner,
  runRecordingHealthToolingProbe,
  type RecordingHealthToolingProbeResult,
} from "./lib/recording-health-tooling";

/**
 * Manual-only tooling probe for the staging recording-health verification.
 *
 * No schedule/cron, no Convex/B2 writes, and no secrets: it only runs
 * `ffmpeg -version` / `ffprobe -version` on the deployment's configured binary
 * paths and reports runtime versions. Safe to invoke only by an operator.
 */
export const recordingHealthToolingProbe = task({
  id: "recording-health-tooling-probe",
  retry: {
    maxAttempts: 1,
  },
  maxDuration: 60,
  run: async (): Promise<RecordingHealthToolingProbeResult> => {
    const result = await runRecordingHealthToolingProbe({
      env: process.env,
      run: createToolingCommandRunner(),
    });
    logger.info("Recording health tooling probe finished", {
      ok: result.ok,
      runtimeNode: result.runtime.node,
      ffmpegPath: result.paths.ffmpeg,
      ffmpegAvailable: result.ffmpeg.available,
      ffmpegVersion: result.ffmpeg.version,
      ffprobePath: result.paths.ffprobe,
      ffprobeAvailable: result.ffprobe.available,
      ffprobeVersion: result.ffprobe.version,
      alertsEnabled: result.alertsEnabled,
    });
    return result;
  },
});
