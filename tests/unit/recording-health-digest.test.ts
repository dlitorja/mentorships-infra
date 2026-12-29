import { describe, expect, it } from "vitest";
import {
  buildRecordingHealthDigestMessage,
  buildRecordingHealthHardFailureMessage,
  failureSignatureForRecordingHealth,
  isRecordingHealthInfrastructureFailure,
  RECORDING_HEALTH_DIGEST_MAX_CHARS,
} from "../../convex/lib/recordingHealthDigest";
import {
  RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG,
  RECORDING_HEALTH_DIGEST_ENABLED_FLAG,
  RECORDING_HEALTH_SHADOW_MS,
  evaluateRecordingHealthDiscordHardFailureGate,
  isRecordingHealthShadowComplete,
  resolveRecordingHealthWebhookUrl,
  sanitizeRecordingHealthCheckId,
  sanitizeRecordingHealthText,
} from "../../convex/lib/recordingHealthPolicy";
import { isRecordingHealthInfrastructureFailure as triggerIsInfrastructureFailure } from "../../src/trigger/lib/recording-health-scheduling";

const NOW = Date.UTC(2026, 11, 20, 15, 0, 0);
const HOUR = 60 * 60 * 1000;
const KNOWN_STEP74_KEY_HASH =
  "sha256:6b6d8c40f8549e042b876fed6235e3761b0da39e00fb057c21b87d84838ef02f";
const DEPLOYMENT = { environment: "convex", host: "synthetic.example" };

describe("recording-health digest content builders", () => {
  it("surfaces the known Step74 failure and warnings without hiding or raw secrets", () => {
    const content = buildRecordingHealthDigestMessage({
      day: "2026-12-20",
      windowStart: NOW - 24 * HOUR,
      windowEnd: NOW,
      shadowStartedAt: NOW - HOUR,
      shadowComplete: false,
      discordHardFailuresAllowed: false,
      deployment: DEPLOYMENT,
      results: [
        {
          sessionIdRef: "sha256:36d60f0db8bb502f",
          recordingKeyHash: KNOWN_STEP74_KEY_HASH,
          status: "fail",
          checks: [
            {
              id: "audio_silence",
              outcome: "fail",
              reason: "max volume -91 dB is at/below -60 dB (silent audio)",
            },
          ],
        },
        {
          sessionIdRef: "sha256:08bb2efe04b9a047",
          recordingKeyHash:
            "sha256:4745d71c9fb59c523ac031cfb2062b7e421424fa2ab6b3abcfcba120c727984f",
          status: "warn",
          checks: [
            {
              id: "video_black",
              outcome: "warn",
              reason: "black frames 50%",
            },
          ],
        },
      ],
    });
    expect(content).toContain(KNOWN_STEP74_KEY_HASH);
    expect(content).toContain("audio_silence");
    expect(content).toContain("max volume -91 dB");
    expect(content).toContain("held from Discord during shadow");
    expect(content).toContain("video_black");
    expect(content).toContain("[digest-only]");
    expect(content).toContain("ops-only");
    expect(content).toContain("no student/instructor notifications");
    expect(content).not.toContain("@everyone");
    expect(content).not.toContain("<@");
    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
  });

  it("surfaces every failure and failure group without hiding results when ffmpeg reasons are verbose", () => {
    const noisyFfmpegReason =
      "video analysis failed: ffmpeg failed: [info] Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/tmp/recording-health-synthetic/recording.mp4': [info] Metadata: [info] major_brand: iso6 [info] Duration: 00:57:44.47, start: 0.000000, bitrate: 4682 kb/s [info] Stream #0:0: Video: h264, yuv420p, 1920x1080, 30 fps";
    const results = [
      ...Array.from({ length: 10 }, (_, index) => ({
        sessionIdRef: `sha256:${(0xa000 + index).toString(16).padStart(16, "0")}`,
        recordingKeyHash: `sha256:${(0xb000 + index).toString(16).padStart(64, "0")}`,
        status: "fail" as const,
        checks: [
          {
            id: "video_black",
            outcome: "fail" as const,
            reason: noisyFfmpegReason,
          },
          {
            id: "video_frozen",
            outcome: "fail" as const,
            reason: noisyFfmpegReason,
          },
        ],
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        sessionIdRef: `sha256:${(0xc000 + index).toString(16).padStart(16, "0")}`,
        recordingKeyHash: `sha256:${(0xd000 + index).toString(16).padStart(64, "0")}`,
        status: "fail" as const,
        checks: [
          {
            id: "audio_silence",
            outcome: "fail" as const,
            reason: "max volume -91 dB is at/below -60 dB (silent audio)",
          },
        ],
      })),
      ...Array.from({ length: 2 }, (_, index) => ({
        sessionIdRef: `sha256:${(0xe000 + index).toString(16).padStart(16, "0")}`,
        recordingKeyHash: `sha256:${(0xf000 + index).toString(16).padStart(64, "0")}`,
        status: "fail" as const,
        checks: [
          {
            id: "task_execution",
            outcome: "fail" as const,
            reason: "Cannot read properties of undefined (reading '_LoggerAPI')",
          },
        ],
      })),
    ];

    const content = buildRecordingHealthDigestMessage({
      day: "2026-12-29",
      windowStart: NOW - 24 * HOUR,
      windowEnd: NOW,
      shadowStartedAt: NOW,
      shadowComplete: false,
      discordHardFailuresAllowed: false,
      deployment: DEPLOYMENT,
      results,
    });

    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
    expect(content).toContain("Results: 15 total · 0 pass · 0 warn · 15 fail");
    expect(content).toContain("video_black+video_frozen ×10");
    expect(content).toContain("audio_silence ×3");
    expect(content).toContain("task_execution ×2");
    expect(content).toContain("Hard failures (15):");
    expect(content).not.toContain("more failure result(s) not listed");
    for (const result of results) {
      expect(content).toContain(result.sessionIdRef);
    }
  });

  it("keeps truthful omission counts when failure group summaries alone exceed the limit", () => {
    const results = Array.from({ length: 30 }, (_, index) => ({
      sessionIdRef: `sha256:${(0x1000 + index).toString(16).padStart(16, "0")}`,
      recordingKeyHash: `sha256:${(0x2000 + index).toString(16).padStart(64, "0")}`,
      status: "fail" as const,
      checks: [
        {
          id: `unique_check_${String(index).padStart(2, "0")}`,
          outcome: "fail" as const,
          reason: `synthetic multi-check failure ${index} ${"detail ".repeat(12)}`,
        },
        {
          id: "video_black",
          outcome: "fail" as const,
          reason: `synthetic video failure ${index} ${"ffmpeg-info ".repeat(12)}`,
        },
      ],
    }));

    const content = buildRecordingHealthDigestMessage({
      day: "2026-12-29",
      windowStart: NOW - 24 * HOUR,
      windowEnd: NOW,
      shadowStartedAt: NOW - HOUR,
      shadowComplete: false,
      discordHardFailuresAllowed: false,
      deployment: DEPLOYMENT,
      results,
    });

    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
    expect(content).toContain("Results: 30 total · 0 pass · 0 warn · 30 fail");
    expect(content).toMatch(
      /\+[1-9][0-9]* more failure (group|result)\(s\) not listed/
    );
    expect(content).toContain("no recordings hidden/removed");
    expect(content).toContain("synthetic.example");
    expect(content).not.toMatch(/…$/);
  });

  it("keeps warning group names and omission counts when warning-only summaries exceed the limit", () => {
    const results = Array.from({ length: 30 }, (_, index) => ({
      sessionIdRef: `sha256:${(0x3000 + index).toString(16).padStart(16, "0")}`,
      recordingKeyHash: `sha256:${(0x4000 + index).toString(16).padStart(64, "0")}`,
      status: "warn" as const,
      checks: [
        {
          id: `warning_check_${String(index).padStart(2, "0")}`,
          outcome: "warn" as const,
          reason: `synthetic warning detail ${index} ${"noise ".repeat(20)}`,
        },
      ],
    }));

    const content = buildRecordingHealthDigestMessage({
      day: "2026-12-29",
      windowStart: NOW - 24 * HOUR,
      windowEnd: NOW,
      shadowStartedAt: NOW - HOUR,
      shadowComplete: false,
      discordHardFailuresAllowed: false,
      deployment: DEPLOYMENT,
      results,
    });

    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
    expect(content).toContain("Results: 30 total · 0 pass · 30 warn · 0 fail");
    expect(content).toContain("warning_check_00");
    expect(content).toMatch(
      /\+[1-9][0-9]* more warning (group|result)\(s\) not listed/
    );
    expect(content).toContain("no recordings hidden/removed");
    expect(content).not.toMatch(/…$/);
  });

  it("labels completed shadow and truncates safely at 1900 chars", () => {
    const results = Array.from({ length: 80 }, (_, index) => ({
      sessionIdRef: `sha256:${String(index).padStart(16, "0")}`,
      recordingKeyHash: `sha256:${String(index).padStart(64, "0")}`,
      status: "warn" as const,
      checks: [
        {
          id: "video_frozen",
          outcome: "warn" as const,
          reason: `static/frozen frames 50% ${"x".repeat(200)}`,
        },
      ],
    }));
    const content = buildRecordingHealthDigestMessage({
      day: "2026-12-20",
      windowStart: NOW - 24 * HOUR,
      windowEnd: NOW,
      shadowStartedAt: NOW - 8 * 24 * HOUR,
      shadowComplete: true,
      discordHardFailuresAllowed: true,
      deployment: DEPLOYMENT,
      results,
    });
    expect(content).toContain("Shadow: complete");
    expect(content).toContain("Discord hard-failure alerts eligible");
    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
  });

  it("builds mention-free sanitized hard-failure messages", () => {
    const content = buildRecordingHealthHardFailureMessage({
      deployment: DEPLOYMENT,
      result: {
        sessionIdRef: "sha256:36d60f0db8bb502f",
        recordingKeyHash: KNOWN_STEP74_KEY_HASH,
        status: "fail",
        checkedAt: NOW,
        checks: [
          {
            id: "audio_silence",
            outcome: "fail",
            // Builder sanitizes again even if a caller hands it raw text.
            reason:
              "max volume -91 dB https://signed.example/x recordings/raw/key.mp4 alice@example.com Bearer secret_synthetic",
          },
        ],
      },
    });
    expect(content).toContain("RECORDING HEALTH HARD FAILURE");
    expect(content).toContain(KNOWN_STEP74_KEY_HASH);
    expect(content).toContain("audio_silence");
    expect(content).not.toContain("https://signed.example");
    expect(content).not.toContain("recordings/raw/key.mp4");
    expect(content).not.toContain("alice@example.com");
    expect(content).not.toContain("secret_synthetic");
    expect(content).toContain("[url]");
    expect(content).toContain("[recording-key]");
    expect(content).toContain("[email]");
    expect(content).toContain("[redacted]");
    expect(content.length).toBeLessThanOrEqual(
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    );
  });
});

describe("recording-health digest-only shadow gate (fail-closed, 7 full days)", () => {
  const oldShadowStart = NOW - RECORDING_HEALTH_SHADOW_MS;
  const envWithBothFlags = {
    [RECORDING_HEALTH_DIGEST_ENABLED_FLAG]: "true",
    [RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG]: "true",
  };

  it("requires 7 full days from persisted shadow start and both exact flags", () => {
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: oldShadowStart,
        env: envWithBothFlags,
      })
    ).toMatchObject({ allowed: true, reason: "allowed", shadowComplete: true });

    // One millisecond short remains held.
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: oldShadowStart + 1,
        env: envWithBothFlags,
      })
    ).toMatchObject({
      allowed: false,
      reason: "shadow_incomplete",
      shadowComplete: false,
    });

    // Missing/backdated-in-future state cannot bypass.
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: null,
        env: envWithBothFlags,
      })
    ).toMatchObject({ allowed: false, reason: "shadow_not_started" });
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: NOW + HOUR,
        env: envWithBothFlags,
      })
    ).toMatchObject({ allowed: false, reason: "shadow_incomplete" });

    // Both flags are exact "true" requirements; digest must stay enabled.
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: oldShadowStart,
        env: {
          [RECORDING_HEALTH_DIGEST_ENABLED_FLAG]: "true",
          [RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG]: "1",
        },
      })
    ).toMatchObject({ allowed: false, reason: "hard_failures_disabled" });
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: oldShadowStart,
        env: {
          [RECORDING_HEALTH_DIGEST_ENABLED_FLAG]: "false",
          [RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG]: "true",
        },
      })
    ).toMatchObject({ allowed: false, reason: "digest_disabled" });

    // Unknown skip/override env vars are ignored.
    expect(
      evaluateRecordingHealthDiscordHardFailureGate({
        now: NOW,
        shadowStartedAt: oldShadowStart + 1,
        env: {
          ...envWithBothFlags,
          RECORDING_HEALTH_SKIP_SHADOW: "true",
          SKIP_SHADOW: "1",
        },
      })
    ).toMatchObject({ allowed: false, reason: "shadow_incomplete" });
    expect(isRecordingHealthShadowComplete(NOW, oldShadowStart)).toBe(true);
    expect(isRecordingHealthShadowComplete(NOW, oldShadowStart + 1)).toBe(false);
  });

  it("trims webhook config and never returns a value for missing/blank config", () => {
    expect(
      resolveRecordingHealthWebhookUrl({ ALERT_WEBHOOK_URL: "  " })
    ).toBeNull();
    expect(resolveRecordingHealthWebhookUrl({})).toBeNull();
    expect(
      resolveRecordingHealthWebhookUrl({
        ALERT_WEBHOOK_URL: " https://discord.example/webhook ",
      })
    ).toBe("https://discord.example/webhook");
  });
});

describe("recording-health sanitizer and failure signatures", () => {
  it("classifies temp-directory and disk-write failures as infrastructure", () => {
    for (const reason of [
      "createTempDir failed: ENOSPC: no space left on device",
      "temporary copy download failed: ENOSPC: no space left on device",
    ]) {
      const result = {
        checks: [
          {
            id: "temp_copy_download",
            outcome: "fail" as const,
            reason,
          },
        ],
      };
      expect(isRecordingHealthInfrastructureFailure(result)).toBe(true);
      expect(triggerIsInfrastructureFailure(result)).toBe(true);
    }
  });

  it("redacts raw URLs/keys/emails/tokens and sanitizes check ids", () => {
    const sanitized = sanitizeRecordingHealthText(
      "https://signed.example/x?X-Amz-Signature=abc recordings/session/key.mp4 user+x@example.com Bearer secret_synthetic secret_test_123",
      300
    );
    expect(sanitized).not.toContain("https://");
    expect(sanitized).not.toContain("recordings/");
    expect(sanitized).not.toContain("user+x@example.com");
    expect(sanitized).not.toContain("secret_synthetic");
    expect(sanitized).toContain("[url]");
    expect(sanitized).toContain("[recording-key]");
    expect(sanitized).toContain("[email]");
    expect(sanitized).toContain("[redacted]");
    expect(sanitizeRecordingHealthCheckId("b2_object_exists")).toBe(
      "b2_object_exists"
    );
    expect(sanitizeRecordingHealthCheckId("bad id!")).toBe("unknown");
  });

  it("classifies infra failures consistently with the Trigger helper", () => {
    const infra = {
      checks: [
        {
          id: "b2_object_exists",
          outcome: "fail" as const,
          reason: "B2 HEAD failed: network timeout",
        },
      ],
    };
    const content = {
      checks: [
        {
          id: "audio_silence",
          outcome: "fail" as const,
          reason: "max volume -91 dB is at/below -60 dB (silent audio)",
        },
      ],
    };
    const corruptMedia = {
      checks: [
        {
          id: "ffprobe_container",
          outcome: "fail" as const,
          reason:
            "FFprobe failed: [mov,mp4,m4a,3gp,3g2,mj2] moov atom not found",
        },
      ],
    };
    const toolTimeout = {
      checks: [
        {
          id: "ffprobe_container",
          outcome: "fail" as const,
          reason: "FFprobe failed: /usr/bin/ffprobe timed out after 60000ms",
        },
      ],
    };
    const videoTimeout = {
      checks: [
        {
          id: "video_black",
          outcome: "fail" as const,
          reason:
            "video analysis failed: /usr/bin/ffmpeg timed out after 2400000ms",
        },
        {
          id: "video_frozen",
          outcome: "fail" as const,
          reason:
            "video analysis failed: /usr/bin/ffmpeg timed out after 2400000ms",
        },
      ],
    };
    const corruptVideo = {
      checks: [
        {
          id: "video_black",
          outcome: "fail" as const,
          reason:
            "video analysis failed: ffmpeg failed: [error] Error while decoding stream #0:0: Invalid data found when processing input",
        },
      ],
    };
    expect(isRecordingHealthInfrastructureFailure(infra)).toBe(true);
    expect(triggerIsInfrastructureFailure(infra)).toBe(true);
    expect(isRecordingHealthInfrastructureFailure(content)).toBe(false);
    expect(triggerIsInfrastructureFailure(content)).toBe(false);
    expect(isRecordingHealthInfrastructureFailure(corruptMedia)).toBe(false);
    expect(triggerIsInfrastructureFailure(corruptMedia)).toBe(false);
    expect(isRecordingHealthInfrastructureFailure(toolTimeout)).toBe(true);
    expect(triggerIsInfrastructureFailure(toolTimeout)).toBe(true);
    expect(isRecordingHealthInfrastructureFailure(videoTimeout)).toBe(true);
    expect(triggerIsInfrastructureFailure(videoTimeout)).toBe(true);
    expect(isRecordingHealthInfrastructureFailure(corruptVideo)).toBe(false);
    expect(triggerIsInfrastructureFailure(corruptVideo)).toBe(false);
    expect(
      failureSignatureForRecordingHealth({
        checks: [
          ...infra.checks,
          {
            id: "audio_silence",
            outcome: "fail",
            reason: "also failed",
          },
        ],
      })
    ).toBe("audio_silence+b2_object_exists");
  });
});
