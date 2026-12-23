import type { BuildExtension } from "@trigger.dev/build";
import { ffmpeg } from "@trigger.dev/build/extensions/core";

/**
 * Deploy-time gate for the FFmpeg build extension used by recording-health.
 *
 * The extension installs static FFmpeg 7 and sets FFMPEG_PATH/FFPROBE_PATH in
 * the Trigger deployment image. It is intentionally off by default so a
 * production deploy built from the same config is unchanged unless an operator
 * explicitly opts in with the exact target value in the deploy process env:
 * - `staging-only` for the staging recording-health verification deploy.
 * - `prod-recording-health` for a separately approved production deploy.
 *
 * Values are compared exactly (no trimming/normalization): padded, wrong-case,
 * or unknown values keep the extension disabled.
 */
export const RECORDING_HEALTH_FFMPEG_EXTENSION_ENV =
  "RECORDING_HEALTH_FFMPEG_EXTENSION";
export const RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE = "staging-only";
export const RECORDING_HEALTH_FFMPEG_EXTENSION_PROD_VALUE =
  "prod-recording-health";
export const RECORDING_HEALTH_FFMPEG_EXTENSION_VERSION = "7";

export type RecordingHealthFfmpegExtensionTarget =
  | "disabled"
  | "staging"
  | "prod";

export function resolveRecordingHealthFfmpegExtensionTarget(
  env: Record<string, string | undefined>
): RecordingHealthFfmpegExtensionTarget {
  const rawValue = env[RECORDING_HEALTH_FFMPEG_EXTENSION_ENV];
  if (rawValue === RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE) {
    return "staging";
  }
  if (rawValue === RECORDING_HEALTH_FFMPEG_EXTENSION_PROD_VALUE) {
    return "prod";
  }
  return "disabled";
}

export function isRecordingHealthFfmpegExtensionEnabled(
  env: Record<string, string | undefined>
): boolean {
  return resolveRecordingHealthFfmpegExtensionTarget(env) !== "disabled";
}

export function recordingHealthFfmpegExtensions(
  env: Record<string, string | undefined>
): BuildExtension[] {
  if (resolveRecordingHealthFfmpegExtensionTarget(env) === "disabled") {
    return [];
  }
  return [
    ffmpeg({ version: RECORDING_HEALTH_FFMPEG_EXTENSION_VERSION }),
  ];
}
