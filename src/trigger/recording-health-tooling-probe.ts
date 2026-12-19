import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { logger, task } from "@trigger.dev/sdk";
import {
  runRecordingHealthToolingProbe,
  type CommandOutput,
  type RecordingHealthToolingProbeResult,
} from "./lib/recording-health-tooling";

const execFileAsync = promisify(execFile);

async function runCommand(
  file: string,
  args: string[]
): Promise<CommandOutput> {
  try {
    const result = await execFileAsync(file, args, {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 15_000,
    });
    return {
      stdout: String(result.stdout ?? ""),
      stderr: String(result.stderr ?? ""),
      exitCode: 0,
    };
  } catch (error) {
    const maybeError = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
    };
    const stderr =
      String(maybeError?.stderr ?? "").trim() ||
      (error instanceof Error ? error.message : String(error));
    return {
      stdout: String(maybeError?.stdout ?? ""),
      stderr,
      exitCode: typeof maybeError?.code === "number" ? maybeError.code : 1,
    };
  }
}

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
      run: runCommand,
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
