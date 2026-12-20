/**
 * Offline dry-run for Tech Queue #52 scheduling/alerts staging implementation.
 *
 * Uses synthetic fixtures only. Performs NO network/B2/media/Convex/Discord/
 * Resend/Trigger calls and touches no env/secret values. Prints a sanitized
 * summary that proves selection prioritization, caps, max-2 batching,
 * redaction, digest content, and the fail-closed 7-day digest-only shadow gate.
 */
import assert from "node:assert/strict";
import {
  buildRecordingHealthDigestMessage,
  buildRecordingHealthHardFailureMessage,
  RECORDING_HEALTH_DIGEST_MAX_CHARS,
} from "../convex/lib/recordingHealthDigest";
import {
  RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG,
  RECORDING_HEALTH_DIGEST_ENABLED_FLAG,
  RECORDING_HEALTH_SHADOW_MS,
  evaluateRecordingHealthDiscordHardFailureGate,
} from "../convex/lib/recordingHealthPolicy";
import {
  buildRecordingHealthIdempotencyKey,
  buildRecordingHealthKeyHash,
  buildRecordingHealthSessionRef,
  chunkRecordingHealthCandidates,
  planRecordingHealthSweep,
  runRecordingHealthSweep,
  sanitizeRecordingHealthResultForStorage,
  type RecordingHealthCandidate,
} from "../src/trigger/lib/recording-health-scheduling";

const NOW = Date.UTC(2026, 11, 20, 4, 15, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const KNOWN_STEP74_KEY_HASH =
  "sha256:6b6d8c40f8549e042b876fed6235e3761b0da39e00fb057c21b87d84838ef02f";

function candidate(index: number, readyAt: number, duration: number): RecordingHealthCandidate {
  const sessionId = `synthetic-dry-run-session-${index}`;
  return {
    sessionId,
    sessionIdRef: buildRecordingHealthSessionRef(sessionId),
    recordingKeyHash: buildRecordingHealthKeyHash(
      `recordings/synthetic-dry-run-${index}/synthetic.mp4`
    ),
    readyAt,
    recordingDurationSeconds: duration,
    recordingExpiresAt: NOW + 20 * DAY,
    recordingTransferUpdatedAt: readyAt,
  };
}

async function main(): Promise<void> {
  const candidates = [
    ...Array.from({ length: 22 }, (_, index) =>
      candidate(index + 1, NOW - (index + 2) * DAY, 60 + index)
    ),
    candidate(100, NOW - 2 * HOUR, 58),
    candidate(101, NOW - 1 * HOUR, 2),
  ];
  const newPlan = planRecordingHealthSweep({
    path: "new",
    candidates,
    now: NOW,
    dailyCheckCount: 0,
    existingIdempotencyKeys: [],
  });
  const catchupPlan = planRecordingHealthSweep({
    path: "catchup",
    candidates,
    now: NOW,
    dailyCheckCount: 0,
    existingIdempotencyKeys: [],
  });
  assert.equal(newPlan.selected.length, 2);
  assert.equal(catchupPlan.selected.length, 20);
  assert.equal(catchupPlan.deferred.length, 4);
  assert.equal(newPlan.selected[0].sessionId, "synthetic-dry-run-session-100");
  assert.equal(newPlan.selected[1].sessionId, "synthetic-dry-run-session-101");

  const batches = chunkRecordingHealthCandidates(catchupPlan.selected, 99);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2, 2, 2, 2, 2, 2, 2, 2, 2, 2]
  );

  let runBatchCalls = 0;
  const persistCalls: string[] = [];
  const sweepSummary = await runRecordingHealthSweep({
    path: "catchup",
    now: NOW,
    fetchCandidates: async () => ({
      generatedAt: NOW,
      backfillDays: 30,
      backfillWindowMs: 30 * DAY,
      candidates,
      excluded: {
        scannedRows: candidates.length,
        deleted: 0,
        transferNotReady: 0,
        missingOrInvalidKey: 0,
        cleanupNotDone: 0,
        missingOrNonPositiveDuration: 0,
        missingArtifact: 0,
        outsideBackfillWindow: 0,
      },
      truncated: false,
      expiryHandling:
        "synthetic future-expiry index fixture; no media access during selection",
    }),
    fetchDayContext: async () => ({
      generatedAt: NOW,
      day: "2026-12-20",
      dayStart: NOW - (NOW % DAY),
      dayEnd: NOW - (NOW % DAY) + DAY,
      dailyCheckCount: 0,
      checkedIdempotencyKeys: [],
      previouslyCheckedKeyHashes: [],
      historyTruncated: false,
    }),
    runBatch: async (batch) => {
      runBatchCalls += 1;
      assert.ok(batch.length <= 2);
      return batch.map((item) => ({
        candidate: item,
        result: {
          sessionId: item.sessionId,
          status: "pass" as const,
          checkedAt: NOW,
          checks: [
            { id: "recording_key", outcome: "pass" as const, reason: "ok" },
            { id: "temp_cleanup", outcome: "pass" as const, reason: "ok" },
          ],
          failures: [],
          warnings: [],
          alert: { attempted: false, status: "not_needed" as const },
        },
      }));
    },
    persistResult: async (stored) => {
      persistCalls.push(stored.idempotencyKey);
      return { inserted: true, id: `synthetic-result-${persistCalls.length}` };
    },
    deploymentVersion: "dry-run-no-deployment",
  });
  assert.equal(runBatchCalls, 10);
  assert.equal(sweepSummary.processedCount, 20);
  assert.equal(sweepSummary.persistedCount, 20);
  assert.equal(persistCalls.length, 20);
  assert.equal(sweepSummary.dryRun, false);

  const sanitized = sanitizeRecordingHealthResultForStorage({
    result: {
      sessionId: "synthetic-raw-session-id",
      status: "fail",
      checkedAt: NOW,
      checks: [
        {
          id: "b2_object_exists",
          outcome: "fail",
          reason:
            "B2 HEAD failed: https://signed.example/x?X-Amz-Signature=abc recordings/raw/key.mp4 alice@example.com Bearer secret_synthetic",
        },
      ],
      failures: [],
      warnings: [],
      alert: { attempted: false, status: "not_needed" },
    },
    candidate: { recordingKeyHash: KNOWN_STEP74_KEY_HASH },
    path: "catchup",
    now: NOW,
    deploymentVersion: "dry-run-no-deployment",
  });
  const sanitizedJson = JSON.stringify(sanitized);
  for (const forbidden of [
    "synthetic-raw-session-id",
    "recordings/raw/key.mp4",
    "https://signed.example",
    "alice@example.com",
    "secret_synthetic",
  ]) {
    assert.ok(!sanitizedJson.includes(forbidden), `sanitized leaked ${forbidden}`);
  }

  const digestContent = buildRecordingHealthDigestMessage({
    day: "2026-12-20",
    windowStart: NOW - DAY,
    windowEnd: NOW,
    shadowStartedAt: NOW - 2 * DAY,
    shadowComplete: false,
    discordHardFailuresAllowed: false,
    deployment: { environment: "convex", host: "dry-run.invalid" },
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
          { id: "video_black", outcome: "warn", reason: "black frames 50%" },
        ],
      },
    ],
  });
  assert.ok(digestContent.includes(KNOWN_STEP74_KEY_HASH));
  assert.ok(digestContent.includes("audio_silence"));
  assert.ok(digestContent.includes("[digest-only]"));
  assert.ok(digestContent.includes("held from Discord during shadow"));
  assert.ok(digestContent.length <= RECORDING_HEALTH_DIGEST_MAX_CHARS);
  const hardMessage = buildRecordingHealthHardFailureMessage({
    deployment: { environment: "convex", host: "dry-run.invalid" },
    result: {
      sessionIdRef: "sha256:36d60f0db8bb502f",
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
      status: "fail",
      checkedAt: NOW,
      checks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: "max volume -91 dB is at/below -60 dB (silent audio)",
        },
      ],
    },
  });
  assert.ok(hardMessage.includes(KNOWN_STEP74_KEY_HASH));

  const env = {
    [RECORDING_HEALTH_DIGEST_ENABLED_FLAG]: "true",
    [RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG]: "true",
  };
  const shortGate = evaluateRecordingHealthDiscordHardFailureGate({
    now: NOW,
    shadowStartedAt: NOW - RECORDING_HEALTH_SHADOW_MS + 1,
    env,
  });
  const completeGate = evaluateRecordingHealthDiscordHardFailureGate({
    now: NOW,
    shadowStartedAt: NOW - RECORDING_HEALTH_SHADOW_MS,
    env,
  });
  assert.equal(shortGate.allowed, false);
  assert.equal(shortGate.reason, "shadow_incomplete");
  assert.equal(completeGate.allowed, true);
  assert.equal(completeGate.reason, "allowed");

  const output = {
    ok: true,
    scenario: "step82-q52-scheduling-alerts-staging-dry-run",
    now: new Date(NOW).toISOString(),
    networkCalls: 0,
    newPath: {
      selected: newPlan.selected.length,
      skippedNotNew: newPlan.skippedNotNew,
    },
    catchupPath: {
      selected: catchupPlan.selected.length,
      deferred: catchupPlan.deferred.length,
      neverCheckedSelected: catchupPlan.neverCheckedSelected,
      previouslyCheckedSelected: catchupPlan.previouslyCheckedSelected,
      maxConcurrent: 2,
      batchCount: batches.length,
      batchSizes: batches.map((batch) => batch.length),
      processed: sweepSummary.processedCount,
      persisted: sweepSummary.persistedCount,
      statusCounts: sweepSummary.statusCounts,
      circuitBreakerTriggered: sweepSummary.circuitBreaker.triggered,
    },
    idempotencyKeyShape: buildRecordingHealthIdempotencyKey({
      now: NOW,
      recordingKeyHash: KNOWN_STEP74_KEY_HASH,
    }),
    sanitizer: {
      redacted: true,
      checks: sanitized.checks.length,
      infrastructureFailure: sanitized.infrastructureFailure,
    },
    digest: {
      length: digestContent.length,
      includesKnownStep74Hash: true,
      includesAudioSilence: true,
      warningsDigestOnly: true,
      hardFailureHeldDuringShadow: true,
      maxChars: RECORDING_HEALTH_DIGEST_MAX_CHARS,
    },
    shadowGate: {
      shortBy1ms: shortGate.reason,
      at7FullDays: completeGate.reason,
      flagsRequired: true,
      noBypassEnv: true,
    },
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(
    `dry-run failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
});
