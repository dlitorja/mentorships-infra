import { describe, expect, it } from "vitest";
import {
  isRecordingHealthFfmpegExtensionEnabled,
  RECORDING_HEALTH_FFMPEG_EXTENSION_ENV,
  recordingHealthFfmpegExtensions,
} from "../../src/recording-health-ffmpeg-config";

describe("recording-health FFmpeg build extension gate", (): void => {
  it("is off by default for production-safe deploys", (): void => {
    expect(isRecordingHealthFfmpegExtensionEnabled({})).toBe(false);
    expect(recordingHealthFfmpegExtensions({})).toEqual([]);
  });

  it("only enables for the explicit staging-only value", (): void => {
    for (const value of ["", "true", "1", "staging", "prod", "STAGING-ONLY"]) {
      expect(
        isRecordingHealthFfmpegExtensionEnabled({
          [RECORDING_HEALTH_FFMPEG_EXTENSION_ENV]: value,
        })
      ).toBe(false);
    }
  });

  it("returns the static FFmpeg 7 build extension when explicitly staged", (): void => {
    const extensions = recordingHealthFfmpegExtensions({
      [RECORDING_HEALTH_FFMPEG_EXTENSION_ENV]: " staging-only ",
    });
    expect(extensions).toHaveLength(1);
    expect(extensions[0]?.name).toBe("ffmpeg");
  });
});
