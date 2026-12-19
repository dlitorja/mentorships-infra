import { describe, expect, it } from "vitest";
import {
  isRecordingHealthFfmpegExtensionEnabled,
  RECORDING_HEALTH_FFMPEG_EXTENSION_ENV,
  RECORDING_HEALTH_FFMPEG_EXTENSION_PROD_VALUE,
  RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE,
  recordingHealthFfmpegExtensions,
  resolveRecordingHealthFfmpegExtensionTarget,
} from "../../src/recording-health-ffmpeg-config";

function envWith(
  value: string | undefined
): Record<string, string | undefined> {
  return { [RECORDING_HEALTH_FFMPEG_EXTENSION_ENV]: value };
}

const disabledValues: Array<string | undefined> = [
  undefined,
  "",
  "true",
  "1",
  "staging",
  "prod",
  "PROD-RECORDING-HEALTH",
  "Prod-Recording-Health",
  "STAGING-ONLY",
  "Staging-Only",
  " staging-only",
  "staging-only ",
  " staging-only ",
  "  staging-only  ",
  "staging-only\n",
  "\tstaging-only",
  " prod-recording-health",
  "prod-recording-health ",
  " prod-recording-health ",
  "  prod-recording-health  ",
  "prod-recording-health\n",
  "\tprod-recording-health",
  "staging-only-prod",
  "prod-recording-health-staging",
  "recording-health",
];

describe("recording-health FFmpeg build extension gate", (): void => {
  it("is off by default for production-safe deploys", (): void => {
    expect(resolveRecordingHealthFfmpegExtensionTarget({})).toBe("disabled");
    expect(isRecordingHealthFfmpegExtensionEnabled({})).toBe(false);
    expect(recordingHealthFfmpegExtensions({})).toEqual([]);
  });

  it("disables all empty, invalid, wrong-case, and whitespace-padded values", (): void => {
    for (const value of disabledValues) {
      const env = envWith(value);
      expect(resolveRecordingHealthFfmpegExtensionTarget(env)).toBe("disabled");
      expect(isRecordingHealthFfmpegExtensionEnabled(env)).toBe(false);
      expect(recordingHealthFfmpegExtensions(env)).toEqual([]);
    }
  });

  it("resolves exact staging-only to staging and returns one ffmpeg extension", (): void => {
    const env = envWith(RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE);
    expect(RECORDING_HEALTH_FFMPEG_EXTENSION_STAGING_VALUE).toBe(
      "staging-only"
    );
    expect(resolveRecordingHealthFfmpegExtensionTarget(env)).toBe("staging");
    expect(isRecordingHealthFfmpegExtensionEnabled(env)).toBe(true);
    const extensions = recordingHealthFfmpegExtensions(env);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]?.name).toBe("ffmpeg");
  });

  it("resolves exact prod-recording-health to prod and returns one ffmpeg extension", (): void => {
    const env = envWith(RECORDING_HEALTH_FFMPEG_EXTENSION_PROD_VALUE);
    expect(RECORDING_HEALTH_FFMPEG_EXTENSION_PROD_VALUE).toBe(
      "prod-recording-health"
    );
    expect(resolveRecordingHealthFfmpegExtensionTarget(env)).toBe("prod");
    expect(isRecordingHealthFfmpegExtensionEnabled(env)).toBe(true);
    const extensions = recordingHealthFfmpegExtensions(env);
    expect(extensions).toHaveLength(1);
    expect(extensions[0]?.name).toBe("ffmpeg");
  });
});
