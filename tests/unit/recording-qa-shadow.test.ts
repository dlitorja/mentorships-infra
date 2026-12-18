import { describe, expect, it } from "vitest";
import {
  CLEF_OMNI_MEDIA_LIMITS,
  PROPOSED_SHADOW_THRESHOLDS,
  classifyModelSignal,
  computeShadowMetrics,
  evaluateShadowRecording,
  planAudioRequests,
  planVideoRequests,
  runRecordingMetadataChecks,
  runShadowHarness,
  type ShadowHarnessCase,
} from "../../src/trigger/lib/recording-qa-shadow";
import {
  metadataFixtures,
  modelFixtures,
} from "./fixtures/recording-qa-shadow-fixtures";

describe("recording metadata checks (offline shadow)", () => {
  it("matches every synthetic metadata fixture expectation via the harness", async () => {
    const result = await runShadowHarness(metadataFixtures, () => []);
    expect(result.mode).toBe("shadow");
    expect(result.records).toHaveLength(metadataFixtures.length);
    for (const record of result.records) {
      expect(record.metadataMismatches).toEqual([]);
      expect(record.report.mode).toBe("shadow");
      expect(record.report.actionsTaken).toEqual([]);
      expect(record.report.writesPerformed).toBe(0);
      expect(record.report.alertsEmitted).toBe(0);
    }
  });

  it("routes metadata failures/warnings into the shadow review queue only", () => {
    const input = metadataFixtures.find(
      (fixture) => fixture.caseId === "metadata-retention-expired"
    )?.input;
    expect(input).toBeDefined();
    const report = evaluateShadowRecording(input!, []);
    expect(
      report.reviewQueue.some(
        (item) =>
          item.source === "metadata" &&
          item.checkId === "retention_schedule"
      )
    ).toBe(true);
    expect(report.actionsTaken).toEqual([]);
    expect(report.writesPerformed).toBe(0);
    expect(report.alertsEmitted).toBe(0);
  });

  it("does not call any model for deterministic checks", () => {
    const input = metadataFixtures[0].input;
    const checks = runRecordingMetadataChecks(input);
    expect(checks.map((check) => check.checkId)).toEqual([
      "artifact_ready",
      "object_key_namespace",
      "consent_alignment",
      "duration_consistency",
      "retention_schedule",
      "daily_cleanup_status",
    ]);
  });
});

describe("Clef-omni media request planning", () => {
  it("splits a 4-hour call into <=300s audio clips packed under the caps", () => {
    const requests = planAudioRequests(4 * 60 * 60);
    const clips = requests.flatMap((request) => request.clips);
    expect(clips).toHaveLength(48);
    expect(requests).toHaveLength(12);
    for (const request of requests) {
      expect(request.kind).toBe("audio");
      expect(request.clips.length).toBeLessThanOrEqual(
        CLEF_OMNI_MEDIA_LIMITS.maxAudioClipsPerRequest
      );
      expect(request.totalBytes).toBeLessThanOrEqual(
        CLEF_OMNI_MEDIA_LIMITS.maxTotalMediaBytes
      );
      expect(request.estimatedTokens).toBeLessThanOrEqual(
        CLEF_OMNI_MEDIA_LIMITS.maxContextTokens
      );
      for (const clip of request.clips) {
        expect(clip.durationSeconds).toBeLessThanOrEqual(
          CLEF_OMNI_MEDIA_LIMITS.maxAudioClipSeconds
        );
        expect(clip.estimatedBytes).toBeLessThanOrEqual(
          CLEF_OMNI_MEDIA_LIMITS.maxAudioClipBytes
        );
      }
    }
    expect(clips[clips.length - 1].endSeconds).toBe(4 * 60 * 60);
  });

  it("creates a short tail clip without zero-length clips", () => {
    const requests = planAudioRequests(901);
    expect(requests).toHaveLength(1);
    expect(
      requests[0].clips.map((clip) => clip.durationSeconds)
    ).toEqual([300, 300, 300, 1]);
  });

  it("rejects clips longer than the 300s audio limit", () => {
    expect(() => planAudioRequests(600, { clipSeconds: 301 })).toThrow(
      /exceeds 300s limit/
    );
  });

  it("rejects a clip whose estimated bytes exceed the 8 MiB clip limit", () => {
    expect(() => planAudioRequests(300, { bitrateKbps: 400 })).toThrow(
      /exceeding/
    );
  });

  it("rejects a request whose estimated tokens exceed the 64k context", () => {
    expect(() =>
      planAudioRequests(4 * 60 * 60, { promptTokensPerRequest: 50_000 })
    ).toThrow(/token context limit/);
  });

  it("plans 60s video clips under the 2-clip / 16 MiB caps", () => {
    const requests = planVideoRequests(600);
    expect(requests).toHaveLength(5);
    for (const request of requests) {
      expect(request.kind).toBe("video");
      expect(request.clips.length).toBeLessThanOrEqual(
        CLEF_OMNI_MEDIA_LIMITS.maxVideoClipsPerRequest
      );
      expect(request.totalBytes).toBeLessThanOrEqual(
        CLEF_OMNI_MEDIA_LIMITS.maxTotalMediaBytes
      );
      for (const clip of request.clips) {
        expect(clip.durationSeconds).toBeLessThanOrEqual(
          CLEF_OMNI_MEDIA_LIMITS.maxVideoClipSeconds
        );
      }
    }
    expect(() => planVideoRequests(600, { clipSeconds: 61 })).toThrow(
      /exceeds 60s limit/
    );
  });
});

describe("shadow decision policy and metrics", () => {
  it("uses flag/uncertain/clear bands without auto-actions", () => {
    const flag = classifyModelSignal({
      checkId: "a",
      job: "audio_quality",
      model: "clef-omni",
      probability: PROPOSED_SHADOW_THRESHOLDS.positiveThreshold,
    });
    expect(flag.verdict).toBe("flag");
    expect(flag.requiresHumanReview).toBe(true);

    const uncertain = classifyModelSignal({
      checkId: "a",
      job: "audio_quality",
      model: "clef-omni",
      probability: 0.5,
    });
    expect(uncertain.verdict).toBe("uncertain");
    expect(uncertain.requiresHumanReview).toBe(true);

    const clear = classifyModelSignal({
      checkId: "a",
      job: "audio_quality",
      model: "clef-omni",
      probability: PROPOSED_SHADOW_THRESHOLDS.negativeThreshold,
    });
    expect(clear.verdict).toBe("clear");
    expect(clear.requiresHumanReview).toBe(false);
  });

  it("rejects invalid probabilities and thresholds", () => {
    expect(() =>
      classifyModelSignal({
        checkId: "a",
        job: "audio_quality",
        model: "clef-omni",
        probability: 1.1,
      })
    ).toThrow(/between 0 and 1/);
    expect(() =>
      classifyModelSignal(
        {
          checkId: "a",
          job: "audio_quality",
          model: "clef-omni",
          probability: 0.5,
        },
        { positiveThreshold: 0.2, negativeThreshold: 0.8 }
      )
    ).toThrow(/thresholds/);
  });

  it("computes offline review-queue metrics from injected fake signals", async () => {
    const signalsByCase = new Map(
      modelFixtures.map((fixture) => [fixture.caseId, fixture.signals])
    );
    const result = await runShadowHarness(
      modelFixtures,
      (_input, caseId) => signalsByCase.get(caseId) ?? []
    );
    expect(result.metrics).toMatchObject({
      labeledPredictions: 5,
      truePositives: 2,
      falsePositives: 1,
      trueNegatives: 1,
      falseNegatives: 1,
      missingPredictions: 1,
      uncertainCount: 1,
      precision: 0.6667,
      recall: 0.6667,
      f1: 0.6667,
      falsePositiveRate: 0.5,
    });
    for (const record of result.records) {
      expect(record.report.actionsTaken).toEqual([]);
      expect(record.report.writesPerformed).toBe(0);
      expect(record.report.alertsEmitted).toBe(0);
      expect(record.metadataMismatches).toEqual([]);
    }
  });

  it("fails open to metadata-only shadow output when an adapter throws", async () => {
    const testCase: ShadowHarnessCase = {
      caseId: "model-adapter-error",
      input: modelFixtures[0].input,
      expectedSignals: { one_way_audio: { expectedPositive: false } },
    };
    const result = await runShadowHarness([testCase], () => {
      throw new Error("vendor unavailable");
    });
    expect(result.records[0].adapterError).toBe("vendor unavailable");
    expect(result.records[0].report.mode).toBe("shadow");
    expect(result.records[0].report.actionsTaken).toEqual([]);
    expect(result.records[0].report.writesPerformed).toBe(0);
    expect(result.records[0].report.alertsEmitted).toBe(0);
    expect(result.records[0].report.metadataChecks.length).toBeGreaterThan(0);
    expect(result.metrics.missingPredictions).toBe(1);
  });

  it("rounds metrics and returns null rates when no labels exist", () => {
    const metrics = computeShadowMetrics([], new Map());
    expect(metrics).toMatchObject({
      labeledPredictions: 0,
      precision: null,
      recall: null,
      f1: null,
      falsePositiveRate: null,
      latencyP50Ms: null,
      latencyP95Ms: null,
    });
  });
});
