import { describe, expect, it, vi } from "vitest";
import {
  applyRecordingHealthLegacyFailureAlert,
  buildRecordingHealthIdempotencyKey,
  buildRecordingHealthKeyHash,
  buildRecordingHealthSessionRef,
  chunkRecordingHealthCandidates,
  evaluateRecordingHealthCircuitBreaker,
  isRecordingHealthInfrastructureFailure,
  planRecordingHealthSweep,
  RECORDING_HEALTH_ALERT_MAX_PER_DAY,
  RECORDING_HEALTH_ALERT_MAX_PER_HOUR,
  RECORDING_HEALTH_BACKFILL_DAYS,
  RECORDING_HEALTH_CHECK_CONCURRENCY,
  RECORDING_HEALTH_CHECK_RETRY,
  RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER,
  RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER,
  RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS,
  RECORDING_HEALTH_MAX_CONCURRENT,
  RECORDING_HEALTH_MAX_PER_DAY,
  RECORDING_HEALTH_MAX_PER_SWEEP,
  RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS,
  RECORDING_HEALTH_RETENTION_DAYS,
  RECORDING_HEALTH_SHADOW_DAYS,
  normalizeRecordingHealthSweepTaskPayload,
  runRecordingHealthSweep,
  sanitizeRecordingHealthResultForStorage,
  shouldRetryRecordingHealthDigestDelivery,
  shouldRetryRecordingHealthResult,
  shouldUseLegacyFailureAlertSender,
  sortRecordingHealthCandidates,
  utcDayForRecordingHealth,
  type RecordingHealthCandidate,
  type RecordingHealthDayContext,
  type RecordingHealthSweepDeps,
} from "../../src/trigger/lib/recording-health-scheduling";
import {
  RECORDING_HEALTH_ALERT_MAX_PER_DAY as POLICY_ALERT_MAX_PER_DAY,
  RECORDING_HEALTH_ALERT_MAX_PER_HOUR as POLICY_ALERT_MAX_PER_HOUR,
  RECORDING_HEALTH_BACKFILL_DAYS as POLICY_BACKFILL_DAYS,
  RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS as POLICY_HARD_FAILURE_COOLDOWN_MS,
  RECORDING_HEALTH_MAX_CONCURRENT as POLICY_MAX_CONCURRENT,
  RECORDING_HEALTH_MAX_PER_DAY as POLICY_MAX_PER_DAY,
  RECORDING_HEALTH_MAX_PER_SWEEP as POLICY_MAX_PER_SWEEP,
  RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS as POLICY_NEW_PRIORITY_WINDOW_MS,
  RECORDING_HEALTH_RETENTION_DAYS as POLICY_RETENTION_DAYS,
  RECORDING_HEALTH_SHADOW_DAYS as POLICY_SHADOW_DAYS,
} from "../../convex/lib/recordingHealthPolicy";
import type { RecordingHealthResult } from "../../src/trigger/lib/recording-health";

const NOW = Date.UTC(2026, 11, 20, 4, 15, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function makeCandidate(
  index: number,
  overrides: Partial<RecordingHealthCandidate> = {}
): RecordingHealthCandidate {
  const sessionId = `synthetic-session-${index}`;
  return {
    sessionId,
    sessionIdRef: buildRecordingHealthSessionRef(sessionId),
    recordingKeyHash: buildRecordingHealthKeyHash(
      `recordings/synthetic-session-${index}/synthetic-recording.mp4`
    ),
    readyAt: NOW - 3 * DAY,
    recordingDurationSeconds: 60 + index,
    recordingExpiresAt: NOW + 20 * DAY,
    recordingTransferUpdatedAt: NOW - 3 * DAY,
    ...overrides,
  };
}

function makePassResult(
  candidate: RecordingHealthCandidate,
  now: number,
  overrides: Partial<RecordingHealthResult> = {}
): RecordingHealthResult {
  const checks = [
    { id: "recording_key", outcome: "pass" as const, reason: "ok" },
    { id: "temp_cleanup", outcome: "pass" as const, reason: "ok" },
  ];
  return {
    sessionId: candidate.sessionId,
    status: "pass",
    checkedAt: now,
    checks,
    failures: [],
    warnings: [],
    alert: { attempted: false, status: "not_needed" },
    ...overrides,
  };
}

function makeFailResult(
  candidate: RecordingHealthCandidate,
  now: number,
  reason: string,
  checkId = "audio_silence"
): RecordingHealthResult {
  const failure = { id: checkId, outcome: "fail" as const, reason };
  return {
    sessionId: candidate.sessionId,
    status: "fail",
    checkedAt: now,
    checks: [
      { id: "recording_key", outcome: "pass", reason: "ok" },
      failure,
    ],
    failures: [failure],
    warnings: [],
    alert: { attempted: false, status: "not_needed" },
  };
}

function makeWarnResult(
  candidate: RecordingHealthCandidate,
  now: number
): RecordingHealthResult {
  const warning = {
    id: "video_black",
    outcome: "warn" as const,
    reason: "black frames 50%",
  };
  return {
    sessionId: candidate.sessionId,
    status: "warn",
    checkedAt: now,
    checks: [
      { id: "recording_key", outcome: "pass", reason: "ok" },
      warning,
    ],
    failures: [],
    warnings: [warning],
    alert: { attempted: false, status: "not_needed" },
  };
}

function makeDeps(options: {
  candidates: RecordingHealthCandidate[];
  now?: number;
  path?: "new" | "catchup";
  dailyCheckCount?: number;
  checkedIdempotencyKeys?: string[];
  previouslyCheckedKeyHashes?: string[];
  dryRun?: boolean;
  runBatch?: RecordingHealthSweepDeps["runBatch"];
  persistResult?: RecordingHealthSweepDeps["persistResult"];
  resumeKeyHashes?: string[];
  onSelectionPlanned?: (recordingKeyHashes: string[]) => Promise<void> | void;
}): {
  deps: RecordingHealthSweepDeps;
  runBatch: ReturnType<typeof vi.fn>;
  persistResult: ReturnType<typeof vi.fn>;
  log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> };
} {
  const now = options.now ?? NOW;
  const runBatch =
    options.runBatch ??
    vi.fn(async (batch: RecordingHealthCandidate[]) =>
      batch.map((candidate) => ({
        candidate,
        result: makePassResult(candidate, now),
      }))
    );
  const persistResult =
    options.persistResult ??
    vi.fn(async () => ({ inserted: true, id: "synthetic-result-id" }));
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const dayContext: RecordingHealthDayContext = {
    generatedAt: now,
    day: utcDayForRecordingHealth(now),
    dayStart: now - (now % DAY),
    dayEnd: now - (now % DAY) + DAY,
    dailyCheckCount: options.dailyCheckCount ?? 0,
    checkedIdempotencyKeys: options.checkedIdempotencyKeys ?? [],
    previouslyCheckedKeyHashes: options.previouslyCheckedKeyHashes ?? [],
    historyTruncated: false,
  };
  return {
    runBatch: runBatch as ReturnType<typeof vi.fn>,
    persistResult: persistResult as ReturnType<typeof vi.fn>,
    log,
    deps: {
      path: options.path ?? "catchup",
      now,
      dryRun: options.dryRun,
      fetchCandidates: async () => ({
        generatedAt: now,
        backfillDays: 30,
        backfillWindowMs: 30 * DAY,
        candidates: options.candidates,
        excluded: {
          scannedRows: options.candidates.length,
          deleted: 0,
          transferNotReady: 0,
          missingOrInvalidKey: 0,
          cleanupNotDone: 0,
          missingOrNonPositiveDuration: 0,
          missingArtifact: 0,
          outsideBackfillWindow: 0,
        },
        truncated: false,
        expiryHandling: "synthetic future-expiry index fixture",
      }),
      fetchDayContext: async () => dayContext,
      runBatch,
      persistResult,
      deploymentVersion: "synthetic-deployment",
      log,
      resumeKeyHashes: options.resumeKeyHashes,
      onSelectionPlanned: options.onSelectionPlanned,
    },
  };
}

describe("recording-health scheduling policy constants", () => {
  it("matches approved decisions and mirrors Convex policy constants", () => {
    expect(RECORDING_HEALTH_BACKFILL_DAYS).toBe(30);
    expect(RECORDING_HEALTH_BACKFILL_DAYS).toBe(POLICY_BACKFILL_DAYS);
    expect(RECORDING_HEALTH_RETENTION_DAYS).toBe(180);
    expect(RECORDING_HEALTH_RETENTION_DAYS).toBe(POLICY_RETENTION_DAYS);
    expect(RECORDING_HEALTH_SHADOW_DAYS).toBe(7);
    expect(RECORDING_HEALTH_SHADOW_DAYS).toBe(POLICY_SHADOW_DAYS);
    expect(RECORDING_HEALTH_MAX_CONCURRENT).toBe(2);
    expect(RECORDING_HEALTH_MAX_CONCURRENT).toBe(POLICY_MAX_CONCURRENT);
    expect(RECORDING_HEALTH_MAX_PER_SWEEP).toBe(20);
    expect(RECORDING_HEALTH_MAX_PER_SWEEP).toBe(POLICY_MAX_PER_SWEEP);
    expect(RECORDING_HEALTH_MAX_PER_DAY).toBe(50);
    expect(RECORDING_HEALTH_MAX_PER_DAY).toBe(POLICY_MAX_PER_DAY);
    expect(RECORDING_HEALTH_ALERT_MAX_PER_HOUR).toBe(10);
    expect(RECORDING_HEALTH_ALERT_MAX_PER_HOUR).toBe(
      POLICY_ALERT_MAX_PER_HOUR
    );
    expect(RECORDING_HEALTH_ALERT_MAX_PER_DAY).toBe(30);
    expect(RECORDING_HEALTH_ALERT_MAX_PER_DAY).toBe(POLICY_ALERT_MAX_PER_DAY);
    expect(RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS).toBe(DAY);
    expect(RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS).toBe(
      POLICY_HARD_FAILURE_COOLDOWN_MS
    );
    expect(RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS).toBe(DAY);
    expect(RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS).toBe(
      POLICY_NEW_PRIORITY_WINDOW_MS
    );
    expect(RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER).toBe("04:15");
    expect(RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER).toBe(
      "15 4 * * *"
    );
  });

  it("configures transient retry 3 with backoff and max 2 concurrency", () => {
    expect(RECORDING_HEALTH_CHECK_RETRY).toEqual({
      maxAttempts: 3,
      factor: 2,
      minTimeoutInMs: 1_000,
      maxTimeoutInMs: 10_000,
      randomize: true,
    });
    expect(RECORDING_HEALTH_CHECK_CONCURRENCY).toEqual({ total: 2 });
  });

  it("applies legacy failure email only to final failures, never passes or intermediate retries", async () => {
    const candidate = makeCandidate(1);
    const passSender = vi.fn(async () => "sent" as const);
    const passResult = await applyRecordingHealthLegacyFailureAlert({
      result: makePassResult(candidate, NOW),
      sendFailureAlert: passSender,
    });
    expect(passSender).not.toHaveBeenCalled();
    expect(passResult.alert).toEqual({
      attempted: false,
      status: "not_needed",
    });

    const failSender = vi.fn(async () => "sent" as const);
    const failResult = await applyRecordingHealthLegacyFailureAlert({
      result: makeFailResult(
        candidate,
        NOW,
        "max volume -91 dB is at/below -60 dB (silent audio)",
        "audio_silence"
      ),
      sendFailureAlert: failSender,
    });
    expect(failSender).toHaveBeenCalledTimes(1);
    expect(failSender.mock.calls[0][0]).toMatchObject({
      sessionId: candidate.sessionId,
      warningCount: 0,
      failedChecks: [
        {
          id: "audio_silence",
          outcome: "fail",
          reason: "max volume -91 dB is at/below -60 dB (silent audio)",
        },
      ],
    });
    expect(failResult.alert).toEqual({ attempted: true, status: "sent" });

    const throwingResult = await applyRecordingHealthLegacyFailureAlert({
      result: makeFailResult(
        candidate,
        NOW,
        "max volume -91 dB is at/below -60 dB (silent audio)",
        "audio_silence"
      ),
      sendFailureAlert: vi.fn(async () => {
        throw new Error("provider down");
      }),
    });
    expect(throwingResult.alert).toEqual({
      attempted: true,
      status: "failed",
      error: "provider down",
    });
  });

  it("keeps legacy Resend sender inert on scheduled/orchestrated runs", () => {
    expect(
      shouldUseLegacyFailureAlertSender({
        metadataSource: "read_only_metadata",
      })
    ).toBe(false);
    expect(
      shouldUseLegacyFailureAlertSender({ disableLegacyFailureAlert: true })
    ).toBe(false);
    expect(shouldUseLegacyFailureAlertSender({ metadataSource: "payload" })).toBe(
      true
    );
    expect(shouldUseLegacyFailureAlertSender({})).toBe(true);
  });
});

describe("hybrid new + daily catchup selection", () => {
  it("selects only newly ready candidates on the new path", () => {
    const newOlder = makeCandidate(1, { readyAt: NOW - 2 * HOUR });
    const newNewer = makeCandidate(2, { readyAt: NOW - 1 * HOUR });
    const old = makeCandidate(3, {
      readyAt: NOW - RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS - 1,
    });
    const plan = planRecordingHealthSweep({
      path: "new",
      candidates: [old, newNewer, newOlder],
      now: NOW,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
    });
    expect(plan.selected.map((candidate) => candidate.sessionId)).toEqual([
      newOlder.sessionId,
      newNewer.sessionId,
    ]);
    expect(plan.skippedNotNew).toBe(1);
  });

  it("prioritizes new recordings and uses deterministic tie-breaks on catchup", () => {
    const oldA = makeCandidate(1, {
      readyAt: NOW - 10 * DAY,
      recordingDurationSeconds: 120,
    });
    const oldB = makeCandidate(2, {
      readyAt: NOW - 10 * DAY,
      recordingDurationSeconds: 30,
    });
    const oldC = makeCandidate(3, {
      readyAt: NOW - 10 * DAY,
      recordingDurationSeconds: 30,
    });
    const newA = makeCandidate(4, { readyAt: NOW - 3 * HOUR });
    const newB = makeCandidate(5, { readyAt: NOW - 4 * HOUR });
    const input = [oldC, newA, oldA, oldB, newB];
    const expected = [newB, newA, oldB, oldC, oldA].map(
      (candidate) => candidate.sessionId
    );
    expect(
      sortRecordingHealthCandidates(input, NOW).map((c) => c.sessionId)
    ).toEqual(expected);
    const plan = planRecordingHealthSweep({
      path: "catchup",
      candidates: input,
      now: NOW,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
    });
    expect(plan.selected.map((candidate) => candidate.sessionId)).toEqual(
      expected
    );
    // Same input in a different order produces the same deterministic plan.
    const shuffled = [oldB, newB, oldA, newA, oldC];
    const plan2 = planRecordingHealthSweep({
      path: "catchup",
      candidates: shuffled,
      now: NOW,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
    });
    expect(plan2.selected.map((candidate) => candidate.sessionId)).toEqual(
      expected
    );
  });

  it("enforces 20/sweep, 50/day and per-day idempotency skipping/backlog deferral", () => {
    const candidates = Array.from({ length: 25 }, (_, index) =>
      makeCandidate(index, {
        readyAt: NOW - (index + 1) * DAY,
        recordingDurationSeconds: 60 + index,
      })
    );
    const capPlan = planRecordingHealthSweep({
      path: "catchup",
      candidates,
      now: NOW,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
    });
    expect(capPlan.maxPerSweep).toBe(20);
    expect(capPlan.maxPerDay).toBe(50);
    expect(capPlan.selected).toHaveLength(20);
    expect(capPlan.deferred).toHaveLength(5);
    expect(capPlan.sweepCapReached).toBe(true);
    expect(capPlan.dailyCapReached).toBe(false);

    const existingKey = buildRecordingHealthIdempotencyKey({
      now: NOW,
      recordingKeyHash: candidates[0].recordingKeyHash,
    });
    const nearDayCap = planRecordingHealthSweep({
      path: "catchup",
      candidates,
      now: NOW,
      dailyCheckCount: 45,
      existingIdempotencyKeys: [existingKey],
    });
    expect(nearDayCap.remainingDaily).toBe(5);
    expect(nearDayCap.selected).toHaveLength(5);
    expect(nearDayCap.skippedAlreadyCheckedToday).toBe(1);
    expect(nearDayCap.sweepCapReached).toBe(true);

    const atCap = planRecordingHealthSweep({
      path: "catchup",
      candidates,
      now: NOW,
      dailyCheckCount: 50,
      existingIdempotencyKeys: [],
    });
    expect(atCap.cap).toBe(0);
    expect(atCap.selected).toEqual([]);
    expect(atCap.dailyCapReached).toBe(true);
  });

  it("puts never-checked recordings ahead of daily repeats so catchup drains the backlog", () => {
    const denseDay = Date.UTC(2026, 11, 21, 4, 15, 0);
    const candidates = Array.from({ length: 25 }, (_, index) =>
      makeCandidate(index, {
        readyAt: denseDay - 10 * DAY,
        recordingDurationSeconds: 60 + index,
      })
    );
    const dayOne = planRecordingHealthSweep({
      path: "catchup",
      candidates,
      now: denseDay,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
    });
    expect(dayOne.selected).toHaveLength(20);
    expect(dayOne.deferred).toHaveLength(5);
    const dayOneKeys = dayOne.selected.map((candidate) =>
      candidate.recordingKeyHash
    );
    const dayTwo = planRecordingHealthSweep({
      path: "catchup",
      candidates,
      now: denseDay + DAY,
      dailyCheckCount: 0,
      existingIdempotencyKeys: [],
      previouslyCheckedKeyHashes: dayOneKeys,
    });
    expect(dayTwo.selected).toHaveLength(20);
    expect(dayTwo.neverCheckedSelected).toBe(5);
    expect(dayTwo.previouslyCheckedSelected).toBe(15);
    // The five never-checked backlog candidates lead; repeats fill remaining slots.
    expect(
      dayTwo.selected.slice(0, 5).map((candidate) => candidate.recordingKeyHash)
    ).toEqual(dayOne.deferred.map((candidate) => candidate.recordingKeyHash));
  });

  it("builds deterministic UTC-day idempotency keys and changes across days", () => {
    const candidate = makeCandidate(1);
    const first = buildRecordingHealthIdempotencyKey({
      now: NOW,
      recordingKeyHash: candidate.recordingKeyHash,
    });
    const sameDay = buildRecordingHealthIdempotencyKey({
      now: NOW + 12 * HOUR,
      recordingKeyHash: candidate.recordingKeyHash,
    });
    const nextDay = buildRecordingHealthIdempotencyKey({
      now: NOW + 24 * HOUR,
      recordingKeyHash: candidate.recordingKeyHash,
    });
    expect(first).toBe(sameDay);
    expect(first).not.toBe(nextDay);
    expect(first).toMatch(
      /^recording-health:\d{4}-\d{2}-\d{2}:sha256:[a-f0-9]{64}$/
    );
  });
});

describe("orchestrator concurrency, dry-run, persistence and idempotency", () => {
  it("dry-run plans selection without running checks, persisting, or leaking raw session ids", async () => {
    const candidates = [makeCandidate(1), makeCandidate(2)];
    const bundle = makeDeps({ candidates, dryRun: true });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(summary.dryRun).toBe(true);
    expect(summary.plan.selectedCount).toBe(2);
    expect(summary.processedCount).toBe(0);
    expect(bundle.runBatch).not.toHaveBeenCalled();
    expect(bundle.persistResult).not.toHaveBeenCalled();
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("synthetic-session-1");
    expect(serialized).not.toContain("synthetic-session-2");
    expect(serialized).toContain(candidates[0].sessionIdRef);
    expect(serialized).toContain(candidates[0].recordingKeyHash);
  });

  it("chunks at max 2 concurrent even when a larger limit is requested", async () => {
    const candidates = Array.from({ length: 5 }, (_, index) =>
      makeCandidate(index)
    );
    expect(
      chunkRecordingHealthCandidates(candidates, 10).map((batch) => batch.length)
    ).toEqual([2, 2, 1]);
    const batchesSeen: number[] = [];
    const bundle = makeDeps({
      candidates,
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) => {
        batchesSeen.push(batch.length);
        expect(batch.length).toBeLessThanOrEqual(2);
        return batch.map((candidate) => ({
          candidate,
          result: makePassResult(candidate, NOW),
        }));
      }),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(batchesSeen).toEqual([2, 2, 1]);
    expect(summary.processedCount).toBe(5);
    expect(summary.persistedCount).toBe(5);
    expect(summary.statusCounts).toEqual({ pass: 5, warn: 0, fail: 0 });
  });

  it("replays are idempotent: already-checked candidates are skipped and duplicate persists reported", async () => {
    const candidates = [makeCandidate(1), makeCandidate(2)];
    const checkedKey = buildRecordingHealthIdempotencyKey({
      now: NOW,
      recordingKeyHash: candidates[0].recordingKeyHash,
    });
    const first = makeDeps({
      candidates,
      checkedIdempotencyKeys: [checkedKey],
    });
    const firstSummary = await runRecordingHealthSweep(first.deps);
    expect(firstSummary.plan.selectedCount).toBe(1);
    expect(firstSummary.processedCount).toBe(1);
    expect(first.runBatch).toHaveBeenCalledTimes(1);

    const replay = makeDeps({
      candidates,
      checkedIdempotencyKeys: candidates.map((candidate) =>
        buildRecordingHealthIdempotencyKey({
          now: NOW,
          recordingKeyHash: candidate.recordingKeyHash,
        })
      ),
    });
    const replaySummary = await runRecordingHealthSweep(replay.deps);
    expect(replaySummary.processedCount).toBe(0);
    expect(replaySummary.plan.selectedCount).toBe(0);
    expect(replay.runBatch).not.toHaveBeenCalled();

    const duplicatePersist = makeDeps({
      candidates: [candidates[0]],
      persistResult: vi.fn(async () => ({ inserted: false, id: "existing" })),
    });
    const duplicateSummary = await runRecordingHealthSweep(duplicatePersist.deps);
    expect(duplicateSummary.persistedCount).toBe(0);
    expect(duplicateSummary.duplicatePersistCount).toBe(1);
  });

  it("keeps the original sweep selection across retries so the sweep cap is not reset", async () => {
    const selectedCandidates = Array.from({ length: 20 }, (_, index) =>
      makeCandidate(index + 1)
    );
    const extraCandidates = [makeCandidate(101), makeCandidate(102)];
    const candidates = [...selectedCandidates, ...extraCandidates];
    const originalKeyHashes = selectedCandidates.map(
      (candidate) => candidate.recordingKeyHash
    );
    const checkedIdempotencyKeys = selectedCandidates
      .slice(0, 18)
      .map((candidate) =>
        buildRecordingHealthIdempotencyKey({
          now: NOW,
          recordingKeyHash: candidate.recordingKeyHash,
        })
      );
    const onSelectionPlanned = vi.fn();
    const bundle = makeDeps({
      candidates,
      dailyCheckCount: 18,
      checkedIdempotencyKeys,
      resumeKeyHashes: originalKeyHashes,
      onSelectionPlanned,
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    const expectedKeys = selectedCandidates
      .slice(18)
      .map((candidate) => candidate.recordingKeyHash);
    expect(summary.plan.selectedCount).toBe(2);
    expect(summary.plan.selected.map((candidate) => candidate.recordingKeyHash)).toEqual(
      expectedKeys
    );
    expect(summary.processedCount).toBe(2);
    expect(summary.persistedCount).toBe(2);
    expect(onSelectionPlanned).toHaveBeenCalledWith(expectedKeys);
    expect(
      extraCandidates.some((candidate) =>
        summary.results.some(
          (result) => result.recordingKeyHash === candidate.recordingKeyHash
        )
      )
    ).toBe(false);
  });

  it("child task errors become sanitized task_execution failures marked infrastructure", async () => {
    const candidate = makeCandidate(1);
    const bundle = makeDeps({
      candidates: [candidate],
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) =>
        batch.map((item) => ({
          candidate: item,
          error: `child failed https://signed.example/x?token=raw for recordings/raw/key.mp4 test@example.com Bearer secret_synthetic`,
        }))
      ),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(summary.statusCounts.fail).toBe(1);
    expect(summary.persistedCount).toBe(1);
    const persisted = bundle.persistResult.mock.calls[0][0] as {
      checks: Array<{ id: string; outcome: string; reason: string }>;
      infrastructureFailure: boolean;
      status: string;
    };
    expect(persisted.status).toBe("fail");
    expect(persisted.infrastructureFailure).toBe(true);
    expect(persisted.checks[0].id).toBe("task_execution");
    expect(persisted.checks[0].outcome).toBe("fail");
    expect(persisted.checks[0].reason).not.toContain("recordings/");
    expect(persisted.checks[0].reason).not.toContain("https://");
    expect(persisted.checks[0].reason).not.toContain("test@example.com");
    expect(persisted.checks[0].reason).not.toContain("secret_synthetic");
  });

  it("sanitizes stored result checks and never stores raw sessionId/key/URL/PII/token", () => {
    const rawSessionId = "raw-session-id-should-not-persist";
    const candidate = makeCandidate(1);
    const result: RecordingHealthResult = {
      sessionId: rawSessionId,
      status: "fail",
      checkedAt: NOW,
      checks: [
        { id: "recording_key", outcome: "pass", reason: "ok" },
        {
          id: "b2_object_exists",
          outcome: "fail",
          reason:
            "B2 HEAD failed: https://signed.example/x?X-Amz-Signature=abc for recordings/raw/session.mp4 owner alice@example.com Bearer secret_synthetic raw-session-id-should-not-persist",
        },
        {
          id: "some-bad id!",
          outcome: "warn",
          reason: "next check reason",
        },
      ],
      failures: [],
      warnings: [],
      alert: { attempted: false, status: "not_needed" },
    };
    const sanitized = sanitizeRecordingHealthResultForStorage({
      result,
      candidate,
      path: "catchup",
      now: NOW,
      deploymentVersion: "deployment-test",
    });
    expect(sanitized.sessionIdRef).toBe(
      buildRecordingHealthSessionRef(rawSessionId)
    );
    expect(sanitized.sessionIdRef).toMatch(/^sha256:[a-f0-9]{16}$/);
    expect(sanitized.recordingKeyHash).toBe(candidate.recordingKeyHash);
    expect(sanitized.idempotencyKey).toMatch(
      /^recording-health:\d{4}-\d{2}-\d{2}:sha256:[a-f0-9]{64}$/
    );
    expect(sanitized.status).toBe("fail");
    expect(sanitized.infrastructureFailure).toBe(true);
    const serialized = JSON.stringify(sanitized);
    for (const forbidden of [
      rawSessionId,
      "recordings/raw/session.mp4",
      "https://signed.example",
      "alice@example.com",
      "Bearer secret_synthetic",
      "secret_synthetic",
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(sanitized.checks[1].reason).toContain("[url]");
    expect(sanitized.checks[1].reason).toContain("[recording-key]");
    expect(sanitized.checks[1].reason).toContain("[email]");
    expect(sanitized.checks[1].reason).toContain("[redacted]");
    expect(sanitized.checks[2].id).toBe("unknown");
  });
});

describe("circuit breaker and systemic failure behavior", () => {
  it("stops remaining batches after 3 consecutive infrastructure failures", async () => {
    const candidates = Array.from({ length: 5 }, (_, index) =>
      makeCandidate(index)
    );
    let batchCall = 0;
    const seen: string[] = [];
    const bundle = makeDeps({
      candidates,
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) => {
        batchCall += 1;
        seen.push(...batch.map((candidate) => candidate.sessionId));
        if (batchCall <= 2) {
          return batch.map((candidate) => ({
            candidate,
            result: makeFailResult(
              candidate,
              NOW,
              "B2 HEAD failed: network timeout",
              "b2_object_exists"
            ),
          }));
        }
        return batch.map((candidate) => ({
          candidate,
          result: makePassResult(candidate, NOW),
        }));
      }),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(bundle.runBatch).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(4);
    expect(summary.processedCount).toBe(4);
    expect(summary.circuitBreaker.triggered).toBe(true);
    expect(summary.circuitBreaker.reason).toBe(
      "consecutive_infrastructure_failures"
    );
    expect(summary.circuitBreaker.consecutiveInfrastructureFailures).toBe(3);
    expect(summary.circuitBreaker.remainingCount).toBe(1);
    expect(bundle.log.error).toHaveBeenCalledTimes(1);
  });

  it("triggers on >25% same-infrastructure failures after at least 4 processed results", async () => {
    const candidates = Array.from({ length: 5 }, (_, index) =>
      makeCandidate(index)
    );
    let batchCall = 0;
    const bundle = makeDeps({
      candidates,
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) => {
        batchCall += 1;
        return batch.map((candidate, index) => {
          const infra = index === 0;
          return {
            candidate,
            result: infra
              ? makeFailResult(
                  candidate,
                  NOW,
                  "range request failed: network_error",
                  "playback_range"
                )
              : makePassResult(candidate, NOW),
          };
        });
      }),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(batchCall).toBe(2);
    expect(summary.processedCount).toBe(4);
    expect(summary.circuitBreaker.triggered).toBe(true);
    expect(summary.circuitBreaker.reason).toBe("infrastructure_failure_ratio");
    expect(summary.circuitBreaker.remainingCount).toBe(1);
  });

  it("does not treat corrupt-media FFprobe failures as systemic infrastructure outages", async () => {
    const candidates = Array.from({ length: 3 }, (_, index) =>
      makeCandidate(index)
    );
    const bundle = makeDeps({
      candidates,
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) =>
        batch.map((candidate) => ({
          candidate,
          result: makeFailResult(
            candidate,
            NOW,
            "FFprobe failed: [mov,mp4,m4a,3gp,3g2,mj2] moov atom not found",
            "ffprobe_container"
          ),
        }))
      ),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(summary.processedCount).toBe(3);
    expect(summary.circuitBreaker.triggered).toBe(false);
    expect(summary.statusCounts).toEqual({ pass: 0, warn: 0, fail: 3 });
  });

  it("does not trip on repeated content failures such as known Step74 audio_silence", async () => {
    const candidates = Array.from({ length: 3 }, (_, index) =>
      makeCandidate(index)
    );
    const bundle = makeDeps({
      candidates,
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) =>
        batch.map((candidate) => ({
          candidate,
          result: makeFailResult(
            candidate,
            NOW,
            "max volume -91 dB is at/below -60 dB (silent audio)",
            "audio_silence"
          ),
        }))
      ),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(summary.processedCount).toBe(3);
    expect(summary.circuitBreaker.triggered).toBe(false);
    expect(summary.statusCounts).toEqual({ pass: 0, warn: 0, fail: 3 });
  });

  it("classifies infrastructure vs content failures and exposes decision helper", () => {
    const candidate = makeCandidate(1);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(candidate, NOW, "B2 HEAD failed: timeout", "b2_object_exists")
      )
    ).toBe(true);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(
          candidate,
          NOW,
          "max volume -91 dB is at/below -60 dB (silent audio)",
          "audio_silence"
        )
      )
    ).toBe(false);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(
          candidate,
          NOW,
          "FFprobe failed: [mov,mp4,m4a,3gp,3g2,mj2] moov atom not found",
          "ffprobe_container"
        )
      )
    ).toBe(false);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(
          candidate,
          NOW,
          "FFprobe failed: /usr/bin/ffprobe timed out after 60000ms",
          "ffprobe_container"
        )
      )
    ).toBe(true);
    const infrastructure = makeFailResult(
      candidate,
      NOW,
      "B2 HEAD failed: network timeout",
      "b2_object_exists"
    );
    const content = makeFailResult(
      candidate,
      NOW,
      "FFprobe failed: [mov,mp4,m4a,3gp,3g2,mj2] moov atom not found",
      "ffprobe_container"
    );
    expect(
      shouldRetryRecordingHealthResult({
        result: infrastructure,
        attemptNumber: 1,
        maxAttempts: 3,
      })
    ).toBe(true);
    expect(
      shouldRetryRecordingHealthResult({
        result: infrastructure,
        attemptNumber: 3,
        maxAttempts: 3,
      })
    ).toBe(false);
    expect(
      shouldRetryRecordingHealthResult({
        result: content,
        attemptNumber: 1,
        maxAttempts: 3,
      })
    ).toBe(false);
    expect(
      shouldRetryRecordingHealthResult({
        result: makeFailResult(
          candidate,
          NOW,
          "max volume -91 dB is at/below -60 dB (silent audio)",
          "audio_silence"
        ),
        attemptNumber: 1,
        maxAttempts: 3,
      })
    ).toBe(false);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(
          candidate,
          NOW,
          "createTempDir failed: ENOSPC: no space left on device",
          "temp_copy_download"
        )
      )
    ).toBe(true);
    expect(
      isRecordingHealthInfrastructureFailure(
        makeFailResult(
          candidate,
          NOW,
          "temporary copy download failed: ENOSPC: no space left on device",
          "temp_copy_download"
        )
      )
    ).toBe(true);
    expect(
      evaluateRecordingHealthCircuitBreaker({
        processedCount: 4,
        consecutiveInfrastructureFailures: 1,
        infraFailureCountsBySignature: new Map(),
        driftDetected: true,
      })
    ).toEqual({ triggered: true, reason: "drift", signature: null });
  });

  it("normalizes manual payloads and ignores Trigger scheduled-task metadata safely", () => {
    expect(normalizeRecordingHealthSweepTaskPayload(undefined)).toEqual({});
    expect(normalizeRecordingHealthSweepTaskPayload(null)).toEqual({});
    expect(
      normalizeRecordingHealthSweepTaskPayload({
        scheduleId: "sched_test",
        type: "IMPERATIVE",
        timestamp: new Date(NOW),
        timezone: "UTC",
        upcoming: [new Date(NOW + DAY)],
      })
    ).toEqual({});
    expect(
      normalizeRecordingHealthSweepTaskPayload({ now: NOW, dryRun: true })
    ).toEqual({ now: NOW, dryRun: true });
    expect(
      normalizeRecordingHealthSweepTaskPayload({ now: 0, dryRun: false })
    ).toEqual({ now: 0 });
    expect(
      normalizeRecordingHealthSweepTaskPayload({ now: null, dryRun: "true" })
    ).toEqual({});
    expect(() =>
      normalizeRecordingHealthSweepTaskPayload({ now: "invalid" })
    ).toThrow("now must be a positive finite timestamp");
  });

  it("retries digest task only for transient delivery failures", () => {
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: { attempted: true, delivered: false, deliveryError: "timeout" },
      })
    ).toBe(true);
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: {
          attempted: true,
          delivered: false,
          deliveryError: "network_error",
        },
      })
    ).toBe(true);
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: { attempted: true, delivered: false, deliveryError: "http_503" },
      })
    ).toBe(true);
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: { attempted: true, delivered: false, deliveryError: "http_400" },
      })
    ).toBe(false);
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: { attempted: false, delivered: false, deliveryError: "timeout" },
      })
    ).toBe(false);
    expect(
      shouldRetryRecordingHealthDigestDelivery({
        digest: { attempted: true, delivered: true },
      })
    ).toBe(false);
  });

  it("attempted warn result persists warn status without alerts", async () => {
    const candidate = makeCandidate(1);
    const bundle = makeDeps({
      candidates: [candidate],
      runBatch: vi.fn(async (batch: RecordingHealthCandidate[]) =>
        batch.map((item) => ({
          candidate: item,
          result: makeWarnResult(item, NOW),
        }))
      ),
    });
    const summary = await runRecordingHealthSweep(bundle.deps);
    expect(summary.statusCounts).toEqual({ pass: 0, warn: 1, fail: 0 });
    expect(bundle.persistResult).toHaveBeenCalledTimes(1);
  });
});
