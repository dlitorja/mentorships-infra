import type { BuildExtension } from "@trigger.dev/build";
import { ffmpeg } from "@trigger.dev/build/extensions/core";

/**
 * Deploy-time gate for the FFmpeg build extension used by the staging-only
 * recording-health verification.
 *
 * The extension installs static FFmpeg 7 and sets FFMPEG_PATH/FFPROBE_PATH in
 * the Trigger deployment image. It is intentionally off by default so a
 * production deploy built from the same config is unchanged unless an operator
 * explicitly opts in for a staging-only verification deploy.
 */
export const RECORDING_HEALTH_FFMPEG_EXTENSION_ENV =
  "RECORDING_HEALTH_FFMPEG_EXTENSION";
export const RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE = "staging-only";
export const RECORDING_HEALTH_FFMPEG_EXTENSION_VERSION = "7";

export function isRecordingHealthFfmpegExtensionEnabled(
  env: Record<string, string | undefined>
): boolean {
  return (
    env[RECORDING_HEALTH_FFMPEG_EXTENSION_ENV]?.trim() ===
    RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE
  );
}

export function recordingHealthFfmpegExtensions(
  env: Record<string, string | undefined>
): BuildExtension[] {
  if (!isRecordingHealthFfmpegExtensionEnabled(env)) return [];
  return [
    ffmpeg({ version: RECORDING_HEALTH_FFMPEG_EXTENSION_VERSION }),
  ];
}
