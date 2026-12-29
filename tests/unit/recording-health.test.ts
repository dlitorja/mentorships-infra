import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DURATION_TOLERANCE,
  RECORDING_HEALTH_THRESHOLDS,
  buildRecordingHealthAlertMessage,
  evaluateAudioClipping,
  evaluateAudioSilence,
  evaluateVideoBlack,
  evaluateVideoFrozen,
  getDurationToleranceSeconds,
  planDecodeSamplePoints,
  runRecordingHealthCheck,
  shouldSendHealthAlert,
  type AudioAnalysis,
  type B2HeadResult,
  type DecodeSamplePoint,
  type HealthAlertResult,
  type HealthCheckResult,
  type RecordingHealthDeps,
  type RecordingHealthFailureAlert,
  type RecordingHealthMetadata,
  type RangeProbeResult,
  type RecordingHealthResult,
  type FfprobeResult,
  type VideoAnalysis,
} from "../../src/trigger/lib/recording-health";
import {
  createAudioAnalysisAdapter,
  createDecodeSampleAdapter,
  createEnvGatedFailureAlertSender,
  createFfprobeAdapter,
  createTempDir,
  createVideoAnalysisAdapter,
  downloadUrlToTempFile,
  getAudioAnalysisTimeoutMs,
  getDownloadTimeoutMs,
  getMediaBinaryTimeoutMs,
  getVideoAnalysisTimeoutMs,
  parseAudioAnalysisOutput,
  parseFfprobeJson,
  parseFrameRate,
  parseVideoAnalysisOutput,
  RECORDING_HEALTH_MEDIA_TIMEOUTS,
  removeTempDir,
  resolveRecordingHealthBinaryPaths,
} from "../../src/trigger/lib/recording-health-adapters";
import {
  CORRUPT_PROBES,
  HEALTHY_AUDIO,
  HEALTHY_PROBE,
  HEALTHY_VIDEO,
  HEALTH_NOW,
  syntheticMetadata,
} from "./fixtures/recording-health-fixtures";

const tempDirs: string[] = [];

afterEach(async (): Promise<void> => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeRealTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "recording-health-test-"));
  tempDirs.push(dir);
  return dir;
}

type TestDepsCalls = {
  removeDirs: string[];
  alerts: RecordingHealthFailureAlert[];
  decodePoints: DecodeSamplePoint[];
  probePaths: string[];
  downloadCalls: Array<{
    destDir: string;
    expectedSize?: number;
    url: string;
  }>;
};

type TestDepsBundle = {
  deps: RecordingHealthDeps;
  calls: TestDepsCalls;
};

function makeDeps(overrides: Partial<RecordingHealthDeps> = {}): TestDepsBundle {
  const calls: TestDepsCalls = {
    removeDirs: [],
    alerts: [],
    decodePoints: [],
    probePaths: [],
    downloadCalls: [],
  };
  const deps: RecordingHealthDeps = {
    getObjectHead: vi.fn(async (): Promise<B2HeadResult> => ({
      exists: true,
      size: 12_000_000,
      contentType: "video/mp4",
    })),
    getSignedPlaybackUrl: vi.fn(
      async (): Promise<string> => "https://signed.example/recordings/synthetic/rec.mp4"
    ),
    fetchRange: vi.fn(async (): Promise<RangeProbeResult> => ({
      status: 206,
      headers: {
        "content-range": "bytes 0-1023/12000000",
        "content-type": "video/mp4",
      },
      bytesRead: 1024,
    })),
    createTempDir: vi.fn(async (): Promise<string> => "/tmp/recording-health-fake"),
    removeTempDir: vi.fn(async (dir: string): Promise<void> => {
      calls.removeDirs.push(dir);
    }),
    downloadToTempFile: vi.fn(async (params): Promise<{ filePath: string }> => {
      calls.downloadCalls.push(params);
      return { filePath: `${params.destDir}/recording.mp4` };
    }),
    probe: vi.fn(async (filePath: string): Promise<FfprobeResult> => {
      calls.probePaths.push(filePath);
      return HEALTHY_PROBE;
    }),
    decodeSample: vi.fn(async (_filePath: string, point: DecodeSamplePoint): Promise<{ ok: boolean }> => {
      calls.decodePoints.push(point);
      return { ok: true };
    }),
    analyzeAudio: vi.fn(async (): Promise<AudioAnalysis> => HEALTHY_AUDIO),
    analyzeVideo: vi.fn(async (): Promise<VideoAnalysis> => HEALTHY_VIDEO),
    sendFailureAlert: vi.fn(
      async (alert: RecordingHealthFailureAlert): Promise<HealthAlertResult> => {
        calls.alerts.push(alert);
        return "sent";
      }
    ),
    ...overrides,
  };
  return { deps, calls };
}

function check(result: RecordingHealthResult, id: string): HealthCheckResult {
  const found = result.checks.find((item): boolean => item.id === id);
  if (!found) throw new Error(`missing check ${id}`);
  return found;
}

describe("metadata checks", (): void => {
  it("passes a clean ready recording with no alert", async (): Promise<void> => {
    const { deps, calls } = makeDeps();
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("pass");
    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.checks.map((item): string => item.id)).toEqual(
      expect.arrayContaining([
        "recording_key",
        "retention_expiry",
        "daily_cleanup_status",
        "b2_object_exists",
        "b2_object_non_empty",
        "b2_content_type",
        "playback_signed_url",
        "playback_range",
        "temp_copy_download",
        "ffprobe_container",
        "video_stream",
        "audio_stream",
        "duration_consistency",
        "decode_samples",
        "audio_silence",
        "audio_clipping",
        "video_black",
        "video_frozen",
        "temp_cleanup",
      ])
    );
    expect(result.alert).toEqual({ attempted: false, status: "not_needed" });
    expect(calls.alerts).toEqual([]);
    expect(calls.removeDirs).toEqual(["/tmp/recording-health-fake"]);
    expect(check(result, "temp_cleanup")).toMatchObject({
      outcome: "pass",
      reason: "temporary copy removed",
    });
  });

  it("fails non-ready transfer and missing or non-recording keys", async (): Promise<void> => {
    const { deps } = makeDeps();
    const notReady = await runRecordingHealthCheck(
      syntheticMetadata({ recordingTransferStatus: "uploading" }),
      deps
    );
    expect(notReady.status).toBe("fail");
    expect(check(notReady, "retention_expiry")).toMatchObject({
      outcome: "fail",
    });
    expect(check(notReady, "retention_expiry").reason).toContain("uploading");

    const { deps: deps2, calls: calls2 } = makeDeps();
    const noKey = await runRecordingHealthCheck(
      syntheticMetadata({ recordingUrl: undefined }),
      deps2
    );
    expect(check(noKey, "recording_key").outcome).toBe("fail");
    expect(check(noKey, "b2_object_exists").outcome).toBe("fail");
    expect(deps2.getObjectHead).not.toHaveBeenCalled();
    expect(check(noKey, "temp_cleanup").outcome).toBe("pass");
    expect(calls2.removeDirs).toEqual([]);
  });

  it("warns within the 24h retention grace and fails once overdue", async (): Promise<void> => {
    const withinGrace = await runRecordingHealthCheck(
      syntheticMetadata({ recordingExpiresAt: HEALTH_NOW - 60 * 60 * 1000 }),
      makeDeps().deps
    );
    expect(withinGrace.status).toBe("warn");
    expect(check(withinGrace, "retention_expiry").outcome).toBe("warn");
    expect(withinGrace.alert.status).toBe("not_needed");

    const overdue = await runRecordingHealthCheck(
      syntheticMetadata({
        recordingExpiresAt:
          HEALTH_NOW - RECORDING_HEALTH_THRESHOLDS.retentionOverdueFailMs - 1,
      }),
      makeDeps().deps
    );
    expect(overdue.status).toBe("fail");
    expect(check(overdue, "retention_expiry").outcome).toBe("fail");
  });

  it("checks Daily cleanup status consistency", async (): Promise<void> => {
    const done = await runRecordingHealthCheck(syntheticMetadata(), makeDeps().deps);
    expect(check(done, "daily_cleanup_status").outcome).toBe("pass");

    const freshPending = await runRecordingHealthCheck(
      syntheticMetadata({
        recordingDailyCleanupStatus: "pending",
        recordingDailyCleanupUpdatedAt: HEALTH_NOW - 60_000,
      }),
      makeDeps().deps
    );
    expect(check(freshPending, "daily_cleanup_status").outcome).toBe("pass");

    const stalePending = await runRecordingHealthCheck(
      syntheticMetadata({
        recordingDailyCleanupStatus: "pending",
        recordingDailyCleanupUpdatedAt:
          HEALTH_NOW - RECORDING_HEALTH_THRESHOLDS.dailyCleanupPendingStuckMs - 1,
      }),
      makeDeps().deps
    );
    expect(stalePending.status).toBe("fail");
    expect(check(stalePending, "daily_cleanup_status").outcome).toBe("fail");

    const failed = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDailyCleanupStatus: "failed" }),
      makeDeps().deps
    );
    expect(failed.status).toBe("fail");
    expect(check(failed, "daily_cleanup_status").outcome).toBe("fail");

    const legacy = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDailyCleanupStatus: undefined }),
      makeDeps().deps
    );
    expect(legacy.status).toBe("warn");
    expect(check(legacy, "daily_cleanup_status").outcome).toBe("warn");
  });
});

describe("B2 object and playback range checks", (): void => {
  it("fails missing, empty, and wrong-content-type objects with clear reasons", async (): Promise<void> => {
    const missing = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({ getObjectHead: vi.fn(async (): Promise<B2HeadResult | null> => null) }).deps
    );
    expect(missing.status).toBe("fail");
    expect(check(missing, "b2_object_exists").outcome).toBe("fail");
    expect(check(missing, "b2_object_non_empty").outcome).toBe("fail");
    expect(check(missing, "playback_signed_url").outcome).toBe("warn");

    const empty = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        getObjectHead: vi.fn(async (): Promise<B2HeadResult> => ({
          exists: true,
          size: 0,
          contentType: "video/mp4",
        })),
      }).deps
    );
    expect(check(empty, "b2_object_non_empty").outcome).toBe("fail");

    const wrongType = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        getObjectHead: vi.fn(async (): Promise<B2HeadResult> => ({
          exists: true,
          size: 100,
          contentType: "application/octet-stream",
        })),
      }).deps
    );
    expect(check(wrongType, "b2_content_type").outcome).toBe("fail");
    expect(check(wrongType, "b2_content_type").reason).toContain(
      "application/octet-stream"
    );

    const webm = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        getObjectHead: vi.fn(async (): Promise<B2HeadResult> => ({
          exists: true,
          size: 12_000_000,
          contentType: "video/webm",
        })),
      }).deps
    );
    expect(webm.status).toBe("warn");
    expect(check(webm, "b2_content_type").outcome).toBe("warn");
    expect(webm.alert.status).toBe("not_needed");
  });

  it("fails B2 HEAD errors without throwing", async (): Promise<void> => {
    const { deps } = makeDeps({
      getObjectHead: vi.fn(async (): Promise<never> => {
        throw new Error("credentials missing");
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("fail");
    expect(check(result, "b2_object_exists").reason).toContain(
      "credentials missing"
    );
  });

  it("verifies signed URL issuance and HTTP Range behavior", async (): Promise<void> => {
    const badUrl = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        getSignedPlaybackUrl: vi.fn(async (): Promise<string> => "http://insecure.example/x"),
      }).deps
    );
    expect(check(badUrl, "playback_signed_url").outcome).toBe("fail");
    expect(check(badUrl, "playback_range").outcome).toBe("warn");

    const signedThrows = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        getSignedPlaybackUrl: vi.fn(async (): Promise<never> => {
          throw new Error("signing denied");
        }),
      }).deps
    );
    expect(check(signedThrows, "playback_signed_url").reason).toContain(
      "signing denied"
    );

    const range200 = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        fetchRange: vi.fn(async (): Promise<RangeProbeResult> => ({
          status: 200,
          headers: { "content-type": "video/mp4" },
          bytesRead: 12000000,
        })),
      }).deps
    );
    expect(check(range200, "playback_range").outcome).toBe("fail");
    expect(check(range200, "playback_range").reason).toContain(
      "expected HTTP 206, got 200"
    );

    const badHeaders = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        fetchRange: vi.fn(async (): Promise<RangeProbeResult> => ({
          status: 206,
          headers: {
            "content-range": "bytes 0-1023/999",
            "content-type": "application/octet-stream",
          },
          bytesRead: 512,
        })),
      }).deps
    );
    expect(check(badHeaders, "playback_range").outcome).toBe("fail");
    const reason = check(badHeaders, "playback_range").reason;
    expect(reason).toContain("content-range");
    expect(reason).toContain("content-type");
    expect(reason).toContain("expected 1024 range bytes, read 512");
  });
});

describe("FFprobe, streams, duration and decode samples", (): void => {
  it("uses the proposed max(5s, 5%) duration tolerance and fails beyond it", async (): Promise<void> => {
    expect(DURATION_TOLERANCE).toEqual({ minSeconds: 5, ratio: 0.05 });
    expect(getDurationToleranceSeconds(40)).toBe(5);
    expect(getDurationToleranceSeconds(600)).toBe(30);

    const passLong = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDurationSeconds: 600 }),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({ ...HEALTHY_PROBE, durationSeconds: 629 })),
      }).deps
    );
    expect(check(passLong, "duration_consistency").outcome).toBe("pass");

    const failLong = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDurationSeconds: 600 }),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({ ...HEALTHY_PROBE, durationSeconds: 631 })),
      }).deps
    );
    expect(failLong.status).toBe("fail");
    expect(check(failLong, "duration_consistency").outcome).toBe("fail");

    const failShort = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDurationSeconds: 40 }),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({ ...HEALTHY_PROBE, durationSeconds: 46 })),
      }).deps
    );
    expect(check(failShort, "duration_consistency").outcome).toBe("fail");

    const missingMetadata = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDurationSeconds: undefined }),
      makeDeps().deps
    );
    expect(missingMetadata.status).toBe("warn");
    expect(check(missingMetadata, "duration_consistency").outcome).toBe("warn");
  });

  it.each(CORRUPT_PROBES)(
    "fails corrupt probe fixture $label with a clear container reason",
    async ({ probe, expectedFailure }): Promise<void> => {
      const { deps, calls } = makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => probe),
      });
      const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
      expect(result.status).toBe("fail");
      expect(check(result, "ffprobe_container").outcome).toBe("fail");
      expect(check(result, "ffprobe_container").reason).toContain(
        expectedFailure
      );
      expect(calls.removeDirs).toHaveLength(1);
    }
  );

  it("fails FFprobe errors and still cleans up the temp copy", async (): Promise<void> => {
    const { deps, calls } = makeDeps({
      probe: vi.fn(async (): Promise<never> => {
        throw new Error("moov atom not found");
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(check(result, "ffprobe_container").outcome).toBe("fail");
    expect(check(result, "ffprobe_container").reason).toContain(
      "moov atom not found"
    );
    expect(calls.removeDirs).toEqual(["/tmp/recording-health-fake"]);
    expect(check(result, "temp_cleanup").outcome).toBe("pass");
    expect(calls.alerts).toHaveLength(1);
  });

  it("validates video and audio stream metadata, allowing audio-only recordings", async (): Promise<void> => {
    const badVideo = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({
          ...HEALTHY_PROBE,
          streams: [
            { type: "video", codec: "h264", width: 0, height: 720, frameRate: 30 },
            HEALTHY_PROBE.streams[1],
          ],
        })),
      }).deps
    );
    expect(check(badVideo, "video_stream").outcome).toBe("fail");

    const badAudio = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({
          ...HEALTHY_PROBE,
          streams: [
            HEALTHY_PROBE.streams[0],
            { type: "audio", codec: "aac", channels: 0, sampleRate: 48000 },
          ],
        })),
      }).deps
    );
    expect(check(badAudio, "audio_stream").outcome).toBe("fail");

    const audioOnly = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({
          ...HEALTHY_PROBE,
          streams: [HEALTHY_PROBE.streams[1]],
        })),
      }).deps
    );
    expect(audioOnly.status).toBe("warn");
    expect(check(audioOnly, "video_stream").outcome).toBe("warn");
    expect(check(audioOnly, "video_black").outcome).toBe("warn");
    expect(check(audioOnly, "video_frozen").outcome).toBe("warn");
    expect(audioOnly.alert.status).toBe("not_needed");

    const noAudio = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        probe: vi.fn(async (): Promise<FfprobeResult> => ({
          ...HEALTHY_PROBE,
          streams: [HEALTHY_PROBE.streams[0]],
        })),
      }).deps
    );
    expect(noAudio.status).toBe("fail");
    expect(check(noAudio, "audio_stream").outcome).toBe("fail");
    expect(check(noAudio, "audio_silence").outcome).toBe("fail");
  });

  it("plans beginning/middle/end decode samples and handles short clips", (): void => {
    expect(planDecodeSamplePoints(0)).toEqual([]);
    expect(planDecodeSamplePoints(-5)).toEqual([]);
    expect(planDecodeSamplePoints(Number.NaN)).toEqual([]);
    expect(planDecodeSamplePoints(1)).toEqual([
      { label: "full", startSeconds: 0, durationSeconds: 1 },
    ]);
    expect(planDecodeSamplePoints(2)).toEqual([
      { label: "full", startSeconds: 0, durationSeconds: 2 },
    ]);
    expect(
      planDecodeSamplePoints(3).map(
        (p): "full" | "start" | "middle" | "end" => p.label
      )
    ).toEqual([
      "start",
      "middle",
      "end",
    ]);
    expect(planDecodeSamplePoints(10)).toEqual([
      { label: "start", startSeconds: 0, durationSeconds: 2 },
      { label: "middle", startSeconds: 4, durationSeconds: 2 },
      { label: "end", startSeconds: 8, durationSeconds: 2 },
    ]);
    expect(planDecodeSamplePoints(600)).toEqual([
      { label: "start", startSeconds: 0, durationSeconds: 2 },
      { label: "middle", startSeconds: 299, durationSeconds: 2 },
      { label: "end", startSeconds: 598, durationSeconds: 2 },
    ]);
  });

  it("fails when any decode sample fails and reports the sample window", async (): Promise<void> => {
    const decodedPoints: DecodeSamplePoint[] = [];
    const { deps, calls } = makeDeps({
      decodeSample: vi.fn(async (_path: string, point: DecodeSamplePoint): Promise<{ ok: boolean; error?: string }> => {
        decodedPoints.push(point);
        return {
          ok: point.label !== "middle",
          error: point.label === "middle" ? "corrupt packet" : undefined,
        };
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("fail");
    expect(check(result, "decode_samples").outcome).toBe("fail");
    expect(check(result, "decode_samples").reason).toContain("middle@299s");
    expect(check(result, "decode_samples").reason).toContain("corrupt packet");
    expect(
      decodedPoints.map((p): "full" | "start" | "middle" | "end" => p.label)
    ).toEqual([
      "start",
      "middle",
      "end",
    ]);
    expect(calls.removeDirs).toHaveLength(1);
  });

  it("handles a 1-second clip with a single full-clip decode sample", async (): Promise<void> => {
    const { deps, calls } = makeDeps({
      probe: vi.fn(async (): Promise<FfprobeResult> => ({ ...HEALTHY_PROBE, durationSeconds: 1 })),
      analyzeAudio: vi.fn(async (): Promise<AudioAnalysis> => ({ ...HEALTHY_AUDIO, durationSeconds: 1 })),
      analyzeVideo: vi.fn(async (): Promise<VideoAnalysis> => ({ ...HEALTHY_VIDEO, durationSeconds: 1 })),
    });
    const result = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDurationSeconds: 1 }),
      deps
    );
    expect(check(result, "decode_samples").outcome).toBe("pass");
    expect(calls.decodePoints).toEqual([
      { label: "full", startSeconds: 0, durationSeconds: 1 },
    ]);
  });
});

describe("audio silence/clipping and video black/frozen checks", (): void => {
  it("evaluates audio silence with pass/warn/fail reasons", (): void => {
    expect(evaluateAudioSilence(HEALTHY_AUDIO, 600).outcome).toBe("pass");
    const fail = evaluateAudioSilence(
      { ...HEALTHY_AUDIO, maxVolumeDb: -61 },
      600
    );
    expect(fail.outcome).toBe("fail");
    expect(fail.reason).toContain("silent audio");
    const warnSilence = evaluateAudioSilence(
      { ...HEALTHY_AUDIO, silenceSeconds: 550 },
      600
    );
    expect(warnSilence.outcome).toBe("warn");
    expect(warnSilence.reason).toContain("silence covers");
    const warnQuiet = evaluateAudioSilence(
      { ...HEALTHY_AUDIO, meanVolumeDb: -46 },
      600
    );
    expect(warnQuiet.outcome).toBe("warn");
    expect(evaluateAudioSilence({ ...HEALTHY_AUDIO, maxVolumeDb: null }, 600).outcome).toBe(
      "fail"
    );
  });

  it("evaluates audio clipping with pass/warn/fail reasons", (): void => {
    expect(evaluateAudioClipping(HEALTHY_AUDIO).outcome).toBe("pass");
    expect(
      evaluateAudioClipping({
        ...HEALTHY_AUDIO,
        clippedSampleCount: 10_000,
      }).outcome
    ).toBe("fail");
    expect(
      evaluateAudioClipping({
        ...HEALTHY_AUDIO,
        clippedSampleCount: 5_000,
      }).outcome
    ).toBe("warn");
    expect(
      evaluateAudioClipping({ ...HEALTHY_AUDIO, totalSampleCount: 0 }).outcome
    ).toBe("fail");
  });

  it("treats valid camera-off black video and screen-share static video as warnings only", async (): Promise<void> => {
    const cameraOff: VideoAnalysis = {
      durationSeconds: 600,
      blackSeconds: 600,
      freezeSeconds: 600,
    };
    expect(evaluateVideoBlack(cameraOff, 600)).toMatchObject({
      outcome: "warn",
    });
    expect(evaluateVideoFrozen(cameraOff, 600)).toMatchObject({
      outcome: "warn",
    });

    const screenShare: VideoAnalysis = {
      durationSeconds: 600,
      blackSeconds: 0,
      freezeSeconds: 550,
    };
    expect(evaluateVideoBlack(screenShare, 600).outcome).toBe("pass");
    expect(evaluateVideoFrozen(screenShare, 600).outcome).toBe("warn");

    const result = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        analyzeVideo: vi.fn(async (): Promise<VideoAnalysis> => screenShare),
      }).deps
    );
    expect(result.status).toBe("warn");
    expect(result.failures).toEqual([]);
    expect(result.alert.status).toBe("not_needed");
  });

  it("fails noisy audio/video analysis errors and alerts once", async (): Promise<void> => {
    const { deps, calls } = makeDeps({
      analyzeAudio: vi.fn(async (): Promise<never> => {
        throw new Error("audio decode failed");
      }),
      analyzeVideo: vi.fn(async (): Promise<never> => {
        throw new Error("video decode failed");
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("fail");
    expect(check(result, "audio_silence").outcome).toBe("fail");
    expect(check(result, "audio_clipping").outcome).toBe("fail");
    expect(check(result, "video_black").outcome).toBe("fail");
    expect(check(result, "video_frozen").outcome).toBe("fail");
    expect(calls.alerts).toHaveLength(1);
    expect(calls.removeDirs).toHaveLength(1);
  });
});

describe("temporary copy cleanup and failure-only alerting", (): void => {
  it("deletes the temporary copy on download failure and alerts on failure", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const { deps, calls } = makeDeps({
      createTempDir: vi.fn(async (): Promise<string> => dir),
      removeTempDir: vi.fn(async (d: string): Promise<void> => {
        calls.removeDirs.push(d);
        await removeTempDir(d);
      }),
      downloadToTempFile: vi.fn(async ({ destDir }: { destDir: string }): Promise<never> => {
        await writeFile(path.join(destDir, "partial.mp4"), "partial");
        throw new Error("download interrupted");
      }),
    });

    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(check(result, "temp_copy_download").outcome).toBe("fail");
    expect(check(result, "temp_copy_download").reason).toContain(
      "download interrupted"
    );
    expect(check(result, "temp_cleanup").outcome).toBe("pass");
    expect(existsSync(dir)).toBe(false);
    expect(calls.removeDirs).toEqual([dir]);
    expect(calls.alerts).toHaveLength(1);
  });

  it("deletes the temporary copy after successful and error paths (real fs)", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const { deps } = makeDeps({
      createTempDir: vi.fn(async (): Promise<string> => dir),
      removeTempDir,
      downloadToTempFile: vi.fn(async ({ destDir }: { destDir: string }): Promise<{ filePath: string }> => {
        const filePath = path.join(destDir, "recording.mp4");
        await writeFile(filePath, "synthetic-media");
        return { filePath };
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("pass");
    expect(check(result, "temp_copy_download").outcome).toBe("pass");
    expect(check(result, "temp_cleanup").outcome).toBe("pass");
    expect(existsSync(dir)).toBe(false);

    const dir2 = await makeRealTempDir();
    const { deps: deps2 } = makeDeps({
      createTempDir: vi.fn(async (): Promise<string> => dir2),
      removeTempDir,
      downloadToTempFile: vi.fn(async ({ destDir }: { destDir: string }): Promise<{ filePath: string }> => {
        const filePath = path.join(destDir, "recording.mp4");
        await writeFile(filePath, "synthetic-media");
        return { filePath };
      }),
      probe: vi.fn(async (): Promise<never> => {
        throw new Error("probe failed");
      }),
    });
    const failed = await runRecordingHealthCheck(syntheticMetadata(), deps2);
    expect(failed.status).toBe("fail");
    expect(existsSync(dir2)).toBe(false);
  });

  it("reports cleanup failures as a failed check and includes it in the failure alert", async (): Promise<void> => {
    const { deps, calls } = makeDeps({
      removeTempDir: vi.fn(async (): Promise<never> => {
        throw new Error("directory busy");
      }),
    });
    const result = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(result.status).toBe("fail");
    expect(check(result, "temp_cleanup").outcome).toBe("fail");
    expect(check(result, "temp_cleanup").reason).toContain("directory busy");
    expect(calls.alerts).toHaveLength(1);
    expect(
      calls.alerts[0].failedChecks.some((c): boolean => c.id === "temp_cleanup")
    ).toBe(true);
  });

  it("calls warn logger with its receiver and never lets logger failures hide a completed result", async (): Promise<void> => {
    class TriggerStyleLogger {
      _LoggerAPI = { log: vi.fn() };
      info(message: string, context?: Record<string, unknown>): void {
        if (!this._LoggerAPI) throw new TypeError("_LoggerAPI missing");
        this._LoggerAPI.log("info", message, context);
      }
      warn(message: string, context?: Record<string, unknown>): void {
        if (!this._LoggerAPI) throw new TypeError("_LoggerAPI missing");
        this._LoggerAPI.log("warn", message, context);
      }
      error(message: string, context?: Record<string, unknown>): void {
        if (!this._LoggerAPI) throw new TypeError("_LoggerAPI missing");
        this._LoggerAPI.log("error", message, context);
      }
    }
    const logger = new TriggerStyleLogger();
    const warned = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({
        log: logger,
        analyzeVideo: vi.fn(async (): Promise<VideoAnalysis> => ({
          durationSeconds: 600,
          blackSeconds: 600,
          freezeSeconds: 0,
        })),
      }).deps
    );
    expect(warned.status).toBe("warn");
    expect(logger._LoggerAPI.log).toHaveBeenCalledWith(
      "warn",
      "Recording health check has warnings",
      expect.objectContaining({ status: "warn" })
    );

    const throwingLogger: NonNullable<RecordingHealthDeps["log"]> = {
      info: vi.fn((): never => {
        throw new Error("logger unavailable");
      }),
      warn: vi.fn((): never => {
        throw new Error("logger unavailable");
      }),
      error: vi.fn((): never => {
        throw new Error("logger unavailable");
      }),
    };
    const passed = await runRecordingHealthCheck(
      syntheticMetadata(),
      makeDeps({ log: throwingLogger }).deps
    );
    expect(passed.status).toBe("pass");
    expect(passed.failures).toEqual([]);
  });

  it("sends exactly one failure-only alert and never alerts on pass/warn", async (): Promise<void> => {
    const pass = await runRecordingHealthCheck(syntheticMetadata(), makeDeps().deps);
    expect(shouldSendHealthAlert(pass)).toBe(false);

    const { deps: warnDeps, calls: warnCalls } = makeDeps({
      analyzeVideo: vi.fn(async (): Promise<VideoAnalysis> => ({
        durationSeconds: 600,
        blackSeconds: 600,
        freezeSeconds: 0,
      })),
    });
    const warn = await runRecordingHealthCheck(syntheticMetadata(), warnDeps);
    expect(warn.status).toBe("warn");
    expect(shouldSendHealthAlert(warn)).toBe(false);
    expect(warnCalls.alerts).toEqual([]);

    const { deps, calls } = makeDeps({
      fetchRange: vi.fn(async (): Promise<never> => {
        throw new Error("range timeout");
      }),
    });
    const fail = await runRecordingHealthCheck(syntheticMetadata(), deps);
    expect(fail.status).toBe("fail");
    expect(shouldSendHealthAlert(fail)).toBe(true);
    expect(calls.alerts).toHaveLength(1);
    const alert = calls.alerts[0];
    expect(alert.sessionId).toBe("synthetic-session-health-001");
    expect(alert.failedChecks.length).toBe(fail.failures.length);
    expect(alert.failedChecks.every((item): boolean => item.outcome === "fail")).toBe(
      true
    );
    expect(alert.warningCount).toBe(fail.warnings.length);
    const message = buildRecordingHealthAlertMessage(alert);
    expect(message.subject).toContain("synthetic-session-health-001");
    expect(message.text).toContain("playback_range");
    expect(message.text).toContain("range request failed");
    expect(message.text).not.toContain("video_black");
    expect(fail.alert).toEqual({ attempted: true, status: "sent" });
  });

  it("records alert-sender errors without masking the failed health result", async (): Promise<void> => {
    const { deps } = makeDeps({
      sendFailureAlert: vi.fn(async (): Promise<never> => {
        throw new Error("email down");
      }),
    });
    const result = await runRecordingHealthCheck(
      syntheticMetadata({ recordingDailyCleanupStatus: "failed" }),
      deps
    );
    expect(result.status).toBe("fail");
    expect(result.alert).toEqual({
      attempted: true,
      status: "failed",
      error: "email down",
    });
  });

  it("keeps the env-gated alert sender disabled by default", async (): Promise<void> => {
    const fetchMock = vi.fn(async (): Promise<Response> => new Response("{}", { status: 200 }));
    const sender = createEnvGatedFailureAlertSender({
      env: {},
      fetchImpl: fetchMock,
    });
    const result = await sender({
      sessionId: "synthetic-session-health-001",
      failedChecks: [{ id: "audio_silence", outcome: "fail", reason: "silent" }],
      warningCount: 0,
      checkedAt: HEALTH_NOW,
    });
    expect(result).toBe("skipped");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns sent/failed promptly with an abort signal and handles timeout", async (): Promise<void> => {
    const alert: RecordingHealthFailureAlert = {
      sessionId: "synthetic-session-health-001",
      failedChecks: [
        { id: "playback_range", outcome: "fail", reason: "range failed" },
      ],
      warningCount: 1,
      checkedAt: HEALTH_NOW,
    };
    const enabledEnv = {
      RECORDING_HEALTH_ALERTS_ENABLED: "true",
      RECORDING_HEALTH_ALERT_EMAIL: "ops@example.test",
      EMAIL_FROM: "from@example.test",
      RESEND_API_KEY: "unit-test-only-placeholder",
    };

    const successFetch = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(init?.method).toBe("POST");
        return new Response("{}", { status: 200 });
      }
    );
    const okSender = createEnvGatedFailureAlertSender({
      env: enabledEnv,
      fetchImpl: successFetch,
    });
    await expect(okSender(alert)).resolves.toBe("sent");
    expect(successFetch).toHaveBeenCalledTimes(1);

    const failingFetch = vi.fn(
      async (): Promise<Response> => new Response("nope", { status: 503 })
    );
    const failSender = createEnvGatedFailureAlertSender({
      env: enabledEnv,
      fetchImpl: failingFetch,
    });
    await expect(failSender(alert)).resolves.toBe("failed");

    const stalledFetch = vi.fn(
      (_url: string, init?: RequestInit): Promise<Response> =>
        new Promise<Response>((_resolve, reject): void => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing abort signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal.addEventListener("abort", (): void => reject(new Error("aborted")), {
            once: true,
          });
        })
    );
    const timeoutSender = createEnvGatedFailureAlertSender({
      env: enabledEnv,
      fetchImpl: stalledFetch,
      timeoutMs: 25,
    });
    const startedAt = Date.now();
    await expect(timeoutSender(alert)).resolves.toBe("failed");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(stalledFetch).toHaveBeenCalledTimes(1);
  });
});

describe("adapter parsers and synthetic local fixture execution", (): void => {
  it("parses valid and corrupt FFprobe JSON fixtures", (): void => {
    const valid = parseFfprobeJson(
      JSON.stringify({
        format: {
          format_name: "mov,mp4,m4a,3gp,3g2,mj2",
          duration: "600.25",
        },
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 1280,
            height: 720,
            avg_frame_rate: "30000/1001",
          },
          {
            codec_type: "audio",
            codec_name: "aac",
            channels: 2,
            sample_rate: "48000",
          },
        ],
      })
    );
    expect(valid.formatName).toContain("mp4");
    expect(valid.durationSeconds).toBe(600.25);
    expect(valid.streams[0].frameRate).toBeCloseTo(29.97002997, 5);
    expect(valid.streams[1].sampleRate).toBe(48000);

    const fallbackDuration = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: "mp4" },
        streams: [{ codec_type: "video", duration: "12.5" }],
      })
    );
    expect(fallbackDuration.durationSeconds).toBe(12.5);

    expect((): FfprobeResult => parseFfprobeJson("not-json")).toThrow(/invalid JSON/);
    expect((): FfprobeResult => parseFfprobeJson("")).toThrow(/invalid JSON/);
    expect((): FfprobeResult => parseFfprobeJson("null")).toThrow(/non-object/);
    expect((): FfprobeResult => parseFfprobeJson('{"format":')).toThrow(/invalid JSON/);
  });

  it("validates malformed probe nested shapes without assertions", (): void => {
    const nullStreams = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: "mp4", duration: "5" },
        streams: [null],
      })
    );
    expect(nullStreams.streams).toEqual([]);
    expect(nullStreams.formatName).toBe("mp4");

    const mixedStreams = parseFfprobeJson(
      JSON.stringify({
        format: { format_name: "mp4", duration: "5" },
        streams: [
          null,
          "bad",
          {
            codec_type: "audio",
            codec_name: "aac",
            channels: 2,
            sample_rate: "48000",
          },
        ],
      })
    );
    expect(mixedStreams.streams).toHaveLength(1);
    expect(mixedStreams.streams[0]).toMatchObject({
      type: "audio",
      codec: "aac",
      channels: 2,
      sampleRate: 48000,
    });

    const malformedFields = parseFfprobeJson(
      JSON.stringify({
        format: null,
        streams: [
          {
            codec_type: null,
            codec_name: 123,
            width: "abc",
            height: {},
            avg_frame_rate: "0/0",
            r_frame_rate: "bad",
            channels: [],
            sample_rate: null,
          },
        ],
      })
    );
    expect(malformedFields.formatName).toBeUndefined();
    expect(malformedFields.streams).toEqual([
      {
        type: undefined,
        codec: undefined,
        width: undefined,
        height: undefined,
        frameRate: undefined,
        channels: undefined,
        sampleRate: undefined,
      },
    ]);

    const nonObjectStreams = parseFfprobeJson(
      JSON.stringify({ format: {}, streams: "not-an-array" })
    );
    expect(nonObjectStreams.streams).toEqual([]);
  });

  it("parses frame rates safely", (): void => {
    expect(parseFrameRate("30/1")).toBe(30);
    expect(parseFrameRate("30000/1001")).toBeCloseTo(29.97003, 4);
    expect(parseFrameRate("0/0")).toBeUndefined();
    expect(parseFrameRate("")).toBeUndefined();
    expect(parseFrameRate("30")).toBe(30);
    expect(parseFrameRate(25)).toBe(25);
    expect(parseFrameRate(-1)).toBeUndefined();
  });

  it("parses ffmpeg audio analysis output including trailing silence and clipping", (): void => {
    const parsed = parseAudioAnalysisOutput(
      [
        "[silencedetect @ 0x] silence_start: 10",
        "[silencedetect @ 0x] silence_end: 15 | silence_duration: 5",
        "[silencedetect @ 0x] silence_start: 590",
        "[volumedetect @ 0x] mean_volume: -20.5 dB",
        "[volumedetect @ 0x] max_volume: -3.2 dB",
        "[Parsed_astats_0 @ 0x] Peak level dB: -3.2",
        "[Parsed_astats_0 @ 0x] Peak count: 0",
        "[Parsed_astats_0 @ 0x] Number of samples: 100000",
      ].join("\n"),
      600
    );
    expect(parsed.silenceSeconds).toBe(15);
    expect(parsed.maxVolumeDb).toBe(-3.2);
    expect(parsed.meanVolumeDb).toBe(-20.5);
    expect(parsed.clippedSampleCount).toBe(0);
    expect(parsed.totalSampleCount).toBe(100000);

    const clipped = parseAudioAnalysisOutput(
      [
        "[volumedetect @ 0x] max_volume: 0.0 dB",
        "[Parsed_astats_0 @ 0x] Peak level dB: 0.0",
        "[Parsed_astats_0 @ 0x] Peak count: 500",
        "[Parsed_astats_0 @ 0x] Number of samples: 10000",
      ].join("\n"),
      10
    );
    expect(clipped.clippedSampleCount).toBe(500);
    expect(clipped.silenceSeconds).toBe(0);
  });

  it("parses ffmpeg video analysis output including separate/trailing freeze events", (): void => {
    const parsed = parseVideoAnalysisOutput(
      [
        "[blackdetect @ 0x] black_start:0 black_end:5 black_duration:5",
        "[freezedetect @ 0x] freeze_start: 10",
        "[freezedetect @ 0x] freeze_duration: 4",
        "[freezedetect @ 0x] freeze_end: 14",
        "[freezedetect @ 0x] freeze_start: 20",
      ].join("\n"),
      30
    );
    expect(parsed.blackSeconds).toBe(5);
    expect(parsed.freezeSeconds).toBe(14);
    expect(parsed.durationSeconds).toBe(30);
  });

  it("executes real adapter spawning with synthetic/corrupt fake binaries", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const goodProbe = path.join(dir, "fake-ffprobe");
    await writeFile(
      goodProbe,
      `#!/bin/sh\nprintf '%s' '{"format":{"format_name":"mp4","duration":"10"},"streams":[{"codec_type":"audio","codec_name":"aac","channels":2,"sample_rate":"48000"}]}'\n`
    );
    await chmod(goodProbe, 0o755);
    const parsed = await createFfprobeAdapter(goodProbe)("synthetic.mp4");
    expect(parsed.formatName).toBe("mp4");
    expect(parsed.durationSeconds).toBe(10);

    const corruptProbe = path.join(dir, "corrupt-ffprobe");
    await writeFile(corruptProbe, "#!/bin/sh\necho 'truncated mp4' >&2\nexit 1\n");
    await chmod(corruptProbe, 0o755);
    await expect(createFfprobeAdapter(corruptProbe)("corrupt.mp4")).rejects.toThrow(
      /truncated mp4/
    );

    const goodDecode = path.join(dir, "fake-ffmpeg-ok");
    await writeFile(
      goodDecode,
      '#!/bin/sh\necho "out_time_us=2000000"\necho "frame=60"\necho "progress=end"\n'
    );
    await chmod(goodDecode, 0o755);
    await expect(
      createDecodeSampleAdapter(goodDecode)("synthetic.mp4", {
        label: "start",
        startSeconds: 0,
        durationSeconds: 2,
      })
    ).resolves.toEqual({ ok: true });

    const badDecode = path.join(dir, "fake-ffmpeg-bad");
    await writeFile(badDecode, "#!/bin/sh\necho 'decode error' >&2\nexit 1\n");
    await chmod(badDecode, 0o755);
    const bad = await createDecodeSampleAdapter(badDecode)("corrupt.mp4", {
      label: "middle",
      startSeconds: 4,
      durationSeconds: 2,
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("decode error");

    const errorButExitZero = path.join(dir, "fake-ffmpeg-error-exit0");
    await writeFile(
      errorButExitZero,
      '#!/bin/sh\necho "out_time_us=2000000"\necho "recoverable corrupt frame" >&2\nexit 0\n'
    );
    await chmod(errorButExitZero, 0o755);
    const errorOutput = await createDecodeSampleAdapter(errorButExitZero)(
      "damaged.mp4",
      { label: "middle", startSeconds: 4, durationSeconds: 2 }
    );
    expect(errorOutput.ok).toBe(false);
    expect(errorOutput.error).toContain("FFmpeg decode error");
    expect(errorOutput.error).toContain("recoverable corrupt frame");

    const emptyExitZero = path.join(dir, "fake-ffmpeg-empty-exit0");
    await writeFile(emptyExitZero, "#!/bin/sh\nexit 0\n");
    await chmod(emptyExitZero, 0o755);
    const emptyOutput = await createDecodeSampleAdapter(emptyExitZero)(
      "empty-window.mp4",
      { label: "end", startSeconds: 8, durationSeconds: 2 }
    );
    expect(emptyOutput.ok).toBe(false);
    expect(emptyOutput.error).toContain("no decoded output");
    expect(emptyOutput.error).toContain("end window");

    const zeroProgress = path.join(dir, "fake-ffmpeg-zero-progress");
    await writeFile(
      zeroProgress,
      '#!/bin/sh\necho "frame=0"\necho "out_time_us=0"\necho "progress=end"\n'
    );
    await chmod(zeroProgress, 0o755);
    const zeroOutput = await createDecodeSampleAdapter(zeroProgress)(
      "zero-window.mp4",
      { label: "start", startSeconds: 0, durationSeconds: 2 }
    );
    expect(zeroOutput.ok).toBe(false);
    expect(zeroOutput.error).toContain("no decoded output");
  });

  it("downloads a temporary copy with mocked fetch and enforces expected size", async (): Promise<void> => {
    const dir = await createTempDir();
    tempDirs.push(dir);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response("fake-mp4-bytes", { status: 200 }))
    );
    const { filePath } = await downloadUrlToTempFile({
      url: "https://signed.example/fake",
      destDir: dir,
      expectedSize: 14,
    });
    expect(await readFile(filePath, "utf8")).toBe("fake-mp4-bytes");

    await expect(
      downloadUrlToTempFile({
        url: "https://signed.example/fake",
        destDir: dir,
        expectedSize: 999,
      })
    ).rejects.toThrow(/expected 999/);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => new Response("missing", { status: 404 }))
    );
    await expect(
      downloadUrlToTempFile({
        url: "https://signed.example/missing",
        destDir: dir,
      })
    ).rejects.toThrow(/HTTP 404/);
  });
});

describe("recording health adapter timeout scaling and return types", (): void => {
  it("scales download timeouts by expected size with floor and cap", (): void => {
    expect(getDownloadTimeoutMs()).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadBaseMs
    );
    expect(getDownloadTimeoutMs(14)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadBaseMs
    );
    expect(getDownloadTimeoutMs(32 * 1024 * 1024)).toBe(256_000);
    expect(getDownloadTimeoutMs(64 * 1024 * 1024)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadMaxMs
    );
    expect(getDownloadTimeoutMs(2 * 1024 * 1024 * 1024)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadMaxMs
    );
    expect(getDownloadTimeoutMs(-1)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadBaseMs
    );
    expect(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadMaxMs +
        RECORDING_HEALTH_MEDIA_TIMEOUTS.audioMaxMs +
        RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs +
        RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryBaseMs * 4
    ).toBeLessThanOrEqual(60 * 60_000);
  });

  it("scales full-file binary timeouts by duration with phase-specific floors and caps", (): void => {
    expect(getMediaBinaryTimeoutMs()).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryBaseMs
    );
    expect(getMediaBinaryTimeoutMs(1)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryBaseMs
    );
    expect(getMediaBinaryTimeoutMs(300)).toBe(300_000);
    expect(getMediaBinaryTimeoutMs(600)).toBe(600_000);
    expect(getMediaBinaryTimeoutMs(10 * 60 * 60)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
    );
    expect(getAudioAnalysisTimeoutMs(10 * 60 * 60)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.audioMaxMs
    );
    expect(getVideoAnalysisTimeoutMs(10 * 60 * 60)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
    );
    expect(getMediaBinaryTimeoutMs(-1)).toBe(
      RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryBaseMs
    );
  });

  it("reports binary timeouts distinctly from damaged media and honors overrides", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const slow = path.join(dir, "slow-ffmpeg");
    await writeFile(slow, "#!/bin/sh\nexec sleep 0.3\n");
    await chmod(slow, 0o755);
    await expect(
      createFfprobeAdapter(slow, { timeoutMs: 20 })("synthetic.mp4")
    ).rejects.toThrow(/timed out after 20ms/);
    await expect(
      createAudioAnalysisAdapter(slow, { timeoutMs: 20 })(
        "synthetic.mp4",
        600
      )
    ).rejects.toThrow(/timed out after 20ms/);
    await expect(
      createVideoAnalysisAdapter(slow, { timeoutMs: 20 })(
        "synthetic.mp4",
        600
      )
    ).rejects.toThrow(/timed out after 20ms/);

    const slowSigtermTrap = path.join(dir, "slow-ffmpeg-sigterm-trap");
    await writeFile(
      slowSigtermTrap,
      "#!/bin/sh\ntrap 'exit 255' TERM\nwhile true; do sleep 0.05; done\n"
    );
    await chmod(slowSigtermTrap, 0o755);
    await expect(
      createVideoAnalysisAdapter(slowSigtermTrap, { timeoutMs: 40 })(
        "synthetic.mp4",
        600
      )
    ).rejects.toThrow(/timed out after 40ms/);
  });

  it("reports download timeouts distinctly from HTTP and size errors", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => {
        const error = new Error("aborted");
        error.name = "TimeoutError";
        throw error;
      })
    );
    await expect(
      downloadUrlToTempFile({
        url: "https://signed.example/slow",
        destDir: dir,
        expectedSize: 14,
        timeoutMs: 25,
      })
    ).rejects.toThrow(/download timed out after 25ms/);
  });
});

describe("recording health decode error and blank config hardening", (): void => {
  it("fails audio/video scans on exit-zero error-level stderr", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const flagGuard =
      'case " $* " in *" -xerror "*) ;; *) echo "missing -xerror" >&2; exit 2;; esac\ncase " $* " in *" level+info "*) ;; *) echo "missing level+info" >&2; exit 2;; esac';

    const audioErr = path.join(dir, "fake-audio-error-level");
    await writeFile(
      audioErr,
      [
        "#!/bin/sh",
        flagGuard,
        "echo '[volumedetect @ 0x] max_volume: -3.2 dB'",
        "echo '[aac @ 0x] [error] recoverable corrupt frame' >&2",
        "exit 0",
      ].join("\n") + "\n"
    );
    await chmod(audioErr, 0o755);
    await expect(
      createAudioAnalysisAdapter(audioErr)("damaged.mp4", 600)
    ).rejects.toThrow(
      /FFmpeg audio analysis decode error: \[aac @ 0x\] \[error\] recoverable corrupt frame/
    );

    const videoErr = path.join(dir, "fake-video-error-level");
    await writeFile(
      videoErr,
      [
        "#!/bin/sh",
        flagGuard,
        "echo '[blackdetect @ 0x] black_start:0 black_end:1 black_duration:1'",
        "echo '[h264 @ 0x] [error] recoverable corrupt frame' >&2",
        "exit 0",
      ].join("\n") + "\n"
    );
    await chmod(videoErr, 0o755);
    await expect(
      createVideoAnalysisAdapter(videoErr)("damaged.mp4", 600)
    ).rejects.toThrow(
      /FFmpeg video analysis decode error: \[h264 @ 0x\] \[error\] recoverable corrupt frame/
    );
  });

  it("surfaces matched error lines on nonzero-exit scans despite long leading output", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const flagGuard =
      'case " $* " in *" -xerror "*) ;; *) echo "missing -xerror" >&2; exit 2;; esac\ncase " $* " in *" level+info "*) ;; *) echo "missing level+info" >&2; exit 2;; esac';
    const longLeading = "metadata-no-error ".repeat(40);

    const audioFail = path.join(dir, "fake-audio-nonzero-long-metadata");
    await writeFile(
      audioFail,
      [
        "#!/bin/sh",
        flagGuard,
        `echo '[info]     title           : ${longLeading}' >&2`,
        "echo '[aac @ 0x] [error] Input buffer exhausted before END element found' >&2",
        "exit 183",
      ].join("\n") + "\n"
    );
    await chmod(audioFail, 0o755);
    await expect(
      createAudioAnalysisAdapter(audioFail)("damaged.mp4", 600)
    ).rejects.toThrow(
      /FFmpeg audio analysis decode error: \[aac @ 0x\] \[error\] Input buffer exhausted before END element found/
    );
    try {
      await createAudioAnalysisAdapter(audioFail)("damaged.mp4", 600);
      throw new Error("expected audio scan to reject");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).not.toContain(
        "metadata-no-error"
      );
    }

    const videoFail = path.join(dir, "fake-video-nonzero-long-metadata");
    await writeFile(
      videoFail,
      [
        "#!/bin/sh",
        flagGuard,
        `echo '[info]     title           : ${longLeading}' >&2`,
        "echo '[h264 @ 0x] [error] Error while decoding stream #0:0: Invalid data found when processing input' >&2",
        "exit 183",
      ].join("\n") + "\n"
    );
    await chmod(videoFail, 0o755);
    await expect(
      createVideoAnalysisAdapter(videoFail)("damaged.mp4", 600)
    ).rejects.toThrow(
      /FFmpeg video analysis decode error: \[h264 @ 0x\] \[error\] Error while decoding stream #0:0: Invalid data found when processing input/
    );
    try {
      await createVideoAnalysisAdapter(videoFail)("damaged.mp4", 600);
      throw new Error("expected video scan to reject");
    } catch (error) {
      expect(error instanceof Error ? error.message : String(error)).not.toContain(
        "metadata-no-error"
      );
    }
  });

  it("uses trailing stderr context when a nonzero scan has no error-level marker", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const flagGuard =
      'case " $* " in *" -xerror "*) ;; *) echo "missing -xerror" >&2; exit 2;; esac\ncase " $* " in *" level+info "*) ;; *) echo "missing level+info" >&2; exit 2;; esac';
    const noMarker = path.join(dir, "fake-video-nonzero-no-marker");
    await writeFile(
      noMarker,
      [
        "#!/bin/sh",
        flagGuard,
        "echo '[info] Input #0, mov,mp4,m4a,3gp,3g2,mj2, from synthetic.mp4' >&2",
        "echo '[info] Duration: 00:57:44.47, start: 0.000000' >&2",
        "echo 'Conversion failed!' >&2",
        "exit 1",
      ].join("\n") + "\n"
    );
    await chmod(noMarker, 0o755);
    await expect(
      createVideoAnalysisAdapter(noMarker)("synthetic.mp4", 600)
    ).rejects.toThrow(/failed: .*Conversion failed!/);
  });

  it("passes healthy audio/video scans with keyword-bearing metadata on stderr", async (): Promise<void> => {
    const dir = await makeRealTempDir();
    const flagGuard =
      'case " $* " in *" -xerror "*) ;; *) echo "missing -xerror" >&2; exit 2;; esac\ncase " $* " in *" level+info "*) ;; *) echo "missing level+info" >&2; exit 2;; esac';

    const audioOk = path.join(dir, "fake-audio-healthy-metadata");
    await writeFile(
      audioOk,
      [
        "#!/bin/sh",
        flagGuard,
        "echo '[info]     title           : Error handling workshop'",
        "echo '[info]     comment         : corrupt failed decode error'",
        "echo '[volumedetect @ 0x] mean_volume: -20 dB'",
        "echo '[volumedetect @ 0x] max_volume: -3 dB'",
        "echo '[Parsed_astats_0 @ 0x] Peak level dB: -3.0'",
        "echo '[Parsed_astats_0 @ 0x] Peak count: 0'",
        "echo '[Parsed_astats_0 @ 0x] Number of samples: 1000'",
      ].join("\n") + "\n"
    );
    await chmod(audioOk, 0o755);
    const audioParsed = await createAudioAnalysisAdapter(audioOk)(
      "ok.mp4",
      600
    );
    expect(audioParsed.maxVolumeDb).toBe(-3);

    const videoOk = path.join(dir, "fake-video-healthy-metadata");
    await writeFile(
      videoOk,
      [
        "#!/bin/sh",
        flagGuard,
        "echo '[info]     title           : Error handling workshop'",
        "echo '[info]     comment         : corrupt failed decode error'",
        "echo '[blackdetect @ 0x] black_start:0 black_end:1 black_duration:1'",
      ].join("\n") + "\n"
    );
    await chmod(videoOk, 0o755);
    const videoParsed = await createVideoAnalysisAdapter(videoOk)(
      "ok.mp4",
      600
    );
    expect(videoParsed.blackSeconds).toBe(1);
  });

  it("falls back to default binaries when FFMPEG/FFPROBE paths are blank", (): void => {
    expect(
      resolveRecordingHealthBinaryPaths(
        {},
        { FFPROBE_PATH: "   ", FFMPEG_PATH: "\t\n" }
      )
    ).toEqual({ ffprobePath: "ffprobe", ffmpegPath: "ffmpeg" });
    expect(
      resolveRecordingHealthBinaryPaths(
        { ffprobePath: "   ", ffmpegPath: " /opt/bin/ffmpeg " },
        { FFPROBE_PATH: "/usr/bin/ffprobe", FFMPEG_PATH: "/usr/bin/ffmpeg" }
      )
    ).toEqual({
      ffprobePath: "/usr/bin/ffprobe",
      ffmpegPath: "/opt/bin/ffmpeg",
    });
  });
});
