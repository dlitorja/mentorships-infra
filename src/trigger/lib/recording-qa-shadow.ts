/**
 * Offline recording-QA shadow prototype (Tech Queue #52).
 *
 * SHADOW / PREP ONLY:
 * - This module performs no network I/O, no Convex/B2 writes, and emits no
 *   alerts or notifications.
 * - It contains vendor media-limit planning, deterministic metadata checks,
 *   a threshold policy and an offline evaluation harness for synthetic
 *   fixtures.
 * - Live vendor adapters (Cloudflare Workers AI Clef-omni/Clef, Baseten
 *   Mammoth-1/Elephant-1) are intentionally out of scope until Dee approves
 *   vendor accounts, privacy/retention terms and any real-recording handling.
 */

/** Limits copied from Cloudflare's Clef-omni model docs (fetched 2026-12-18). */
export const CLEF_OMNI_MEDIA_LIMITS = {
  maxAudioClipSeconds: 300,
  maxAudioClipsPerRequest: 4,
  maxAudioClipBytes: 8 * 1024 * 1024,
  maxVideoClipSeconds: 60,
  maxVideoClipsPerRequest: 2,
  maxVideoClipBytes: 16 * 1024 * 1024,
  maxTotalMediaBytes: 16 * 1024 * 1024,
  maxContextTokens: 64_000,
  maxQuestionsPerRequest: 64,
  audioTokensPerMinute: 780,
  videoTokensPerMinute480p: 8_600,
  videoTokensPerMinuteMax: 15_400,
  videoAudioTokensPerMinute: 780,
} as const;

export type RecordingTransferStatus =
  | "pending"
  | "uploading"
  | "ready"
  | "failed"
  | "purged";

export type RecordingDailyCleanupStatus = "pending" | "done" | "failed";

/**
 * Minimal read-only snapshot of the session fields the deterministic shadow
 * checks need. In a future approved integration the caller projects these
 * from `sessions` and the recordings-bucket HEAD response; this module never
 * touches Convex or B2 itself.
 */
export type ShadowRecordingInput = {
  sessionId: string;
  recordingTransferStatus?: RecordingTransferStatus;
  recordingUrl?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingConsent: boolean;
  instructorRecordingConsent?: boolean;
  studentRecordingConsent?: boolean;
  recordingDailyCleanupStatus?: RecordingDailyCleanupStatus;
  objectProbe?: {
    exists: boolean;
    bytes: number;
    probedDurationSeconds?: number;
  };
  now: number;
};

export type MetadataCheckOutcome = "pass" | "fail" | "warn" | "skip";

export type MetadataCheckResult = {
  checkId: string;
  outcome: MetadataCheckOutcome;
  severity: "info" | "warn" | "critical";
  detail: string;
};

function hasReadyArtifact(input: ShadowRecordingInput): boolean {
  return (
    input.recordingTransferStatus === "ready" &&
    typeof input.recordingUrl === "string" &&
    input.recordingUrl.startsWith("recordings/") &&
    input.objectProbe?.exists === true &&
    input.objectProbe.bytes > 0
  );
}

/** Deterministic checks. These do not call a model and never mutate state. */
export function runRecordingMetadataChecks(
  input: ShadowRecordingInput
): MetadataCheckResult[] {
  const checks: MetadataCheckResult[] = [];
  const status = input.recordingTransferStatus;

  if (status !== "ready") {
    checks.push({
      checkId: "artifact_ready",
      outcome: "skip",
      severity: "info",
      detail: `transfer status is ${status ?? "undefined"}; artifact QA waits for ready`,
    });
  } else if (typeof input.recordingUrl !== "string" || !input.recordingUrl.startsWith("recordings/")) {
    checks.push({
      checkId: "artifact_ready",
      outcome: "fail",
      severity: "critical",
      detail: "ready recording has no recordings/ B2 key",
    });
  } else if (!input.objectProbe) {
    checks.push({
      checkId: "artifact_ready",
      outcome: "warn",
      severity: "warn",
      detail: "no B2 object probe supplied; object existence not verified",
    });
  } else if (!input.objectProbe.exists) {
    checks.push({
      checkId: "artifact_ready",
      outcome: "fail",
      severity: "critical",
      detail: "ready recording object is missing from B2 probe",
    });
  } else if (input.objectProbe.bytes <= 0) {
    checks.push({
      checkId: "artifact_ready",
      outcome: "fail",
      severity: "critical",
      detail: "ready recording object has non-positive byte size",
    });
  } else {
    checks.push({
      checkId: "artifact_ready",
      outcome: "pass",
      severity: "info",
      detail: `ready recording object exists (${input.objectProbe.bytes} bytes)`,
    });
  }

  if (input.recordingUrl === undefined) {
    checks.push({
      checkId: "object_key_namespace",
      outcome: "skip",
      severity: "info",
      detail: "no recordingUrl on row",
    });
  } else if (input.recordingUrl.startsWith("recordings/")) {
    checks.push({
      checkId: "object_key_namespace",
      outcome: "pass",
      severity: "info",
      detail: "recordingUrl uses the recordings/ prefix",
    });
  } else {
    checks.push({
      checkId: "object_key_namespace",
      outcome: "fail",
      severity: "critical",
      detail: "recordingUrl is outside the recordings/ namespace",
    });
  }

  const hasRecording =
    input.recordingTransferStatus === "ready" || input.recordingUrl !== undefined;
  if (!hasRecording) {
    checks.push({
      checkId: "consent_alignment",
      outcome: "skip",
      severity: "info",
      detail: "no recording artifact on row",
    });
  } else if (input.recordingConsent !== true) {
    checks.push({
      checkId: "consent_alignment",
      outcome: "fail",
      severity: "critical",
      detail: "recording artifact exists but combined recordingConsent is not true",
    });
  } else if (
    input.instructorRecordingConsent === false ||
    input.studentRecordingConsent === false
  ) {
    checks.push({
      checkId: "consent_alignment",
      outcome: "fail",
      severity: "critical",
      detail: "recording artifact exists but a per-party consent flag is false",
    });
  } else {
    checks.push({
      checkId: "consent_alignment",
      outcome: "pass",
      severity: "info",
      detail: "combined and recorded per-party consent flags do not object",
    });
  }

  if (
    status !== "ready" ||
    !input.objectProbe ||
    input.objectProbe.probedDurationSeconds === undefined
  ) {
    checks.push({
      checkId: "duration_consistency",
      outcome: "skip",
      severity: "info",
      detail: "no ready object probe duration to compare",
    });
  } else if (
    input.recordingDurationSeconds === undefined ||
    !Number.isFinite(input.recordingDurationSeconds) ||
    input.recordingDurationSeconds <= 0
  ) {
    checks.push({
      checkId: "duration_consistency",
      outcome: "warn",
      severity: "warn",
      detail: "row is missing a positive recordingDurationSeconds",
    });
  } else {
    const expected = input.recordingDurationSeconds;
    const probed = input.objectProbe.probedDurationSeconds;
    const tolerance = Math.max(5, expected * 0.05);
    const delta = Math.abs(probed - expected);
    if (delta > tolerance) {
      checks.push({
        checkId: "duration_consistency",
        outcome: "fail",
        severity: "critical",
        detail: `probed duration ${probed}s differs from row ${expected}s by ${delta.toFixed(1)}s (tolerance ${tolerance.toFixed(1)}s)`,
      });
    } else {
      checks.push({
        checkId: "duration_consistency",
        outcome: "pass",
        severity: "info",
        detail: `probed duration ${probed}s is within ${tolerance.toFixed(1)}s of row ${expected}s`,
      });
    }
  }

  if (status !== "ready") {
    checks.push({
      checkId: "retention_schedule",
      outcome: "skip",
      severity: "info",
      detail: "retention schedule is checked only for ready recordings",
    });
  } else if (
    input.recordingExpiresAt === undefined ||
    !Number.isFinite(input.recordingExpiresAt)
  ) {
    checks.push({
      checkId: "retention_schedule",
      outcome: "warn",
      severity: "warn",
      detail: "ready recording has no finite recordingExpiresAt",
    });
  } else if (input.recordingExpiresAt <= input.now) {
    checks.push({
      checkId: "retention_schedule",
      outcome: "fail",
      severity: "critical",
      detail: "ready recording is past recordingExpiresAt but not purged",
    });
  } else {
    checks.push({
      checkId: "retention_schedule",
      outcome: "pass",
      severity: "info",
      detail: "ready recording has a future recordingExpiresAt",
    });
  }

  if (input.recordingDailyCleanupStatus === undefined) {
    checks.push({
      checkId: "daily_cleanup_status",
      outcome: "skip",
      severity: "info",
      detail: "legacy row without recordingDailyCleanupStatus",
    });
  } else if (input.recordingDailyCleanupStatus === "failed") {
    checks.push({
      checkId: "daily_cleanup_status",
      outcome: "warn",
      severity: "warn",
      detail: "Daily source cleanup failed; B2 copy remains the source of truth",
    });
  } else {
    checks.push({
      checkId: "daily_cleanup_status",
      outcome: "pass",
      severity: "info",
      detail: `Daily cleanup status is ${input.recordingDailyCleanupStatus}`,
    });
  }

  return checks;
}

export type PlannedMediaClip = {
  clipIndex: number;
  startSeconds: number;
  endSeconds: number;
  durationSeconds: number;
  estimatedBytes: number;
};

export type PlannedMediaRequest = {
  requestIndex: number;
  kind: "audio" | "video";
  clips: PlannedMediaClip[];
  totalBytes: number;
  estimatedTokens: number;
};

type MediaPlanOptions = {
  clipSeconds?: number;
  bitrateKbps?: number;
  promptTokensPerRequest?: number;
  maxClipsPerRequest?: number;
};

type InternalPlanOptions = Required<MediaPlanOptions> & {
  maxClipSeconds: number;
  maxClipBytes: number;
  maxClips: number;
  maxTotalBytes: number;
  tokensPerMinute: number;
};

function assertPositiveNumber(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
}

function planMediaRequests(
  durationSeconds: number,
  kind: "audio" | "video",
  options: InternalPlanOptions
): PlannedMediaRequest[] {
  assertPositiveNumber("durationSeconds", durationSeconds);
  const clipSeconds = options.clipSeconds;
  assertPositiveNumber("clipSeconds", clipSeconds);
  if (clipSeconds > options.maxClipSeconds) {
    throw new Error(
      `${kind} clipSeconds ${clipSeconds} exceeds ${options.maxClipSeconds}s limit`
    );
  }
  const maxClips = options.maxClipsPerRequest;
  if (!Number.isInteger(maxClips) || maxClips < 1 || maxClips > options.maxClips) {
    throw new Error(
      `${kind} maxClipsPerRequest must be an integer from 1 to ${options.maxClips}`
    );
  }
  assertPositiveNumber("bitrateKbps", options.bitrateKbps);
  if (!Number.isFinite(options.promptTokensPerRequest) || options.promptTokensPerRequest < 0) {
    throw new Error("promptTokensPerRequest must be a non-negative finite number");
  }

  const clips: PlannedMediaClip[] = [];
  let start = 0;
  let clipIndex = 0;
  while (start < durationSeconds) {
    const end = Math.min(start + clipSeconds, durationSeconds);
    const duration = end - start;
    if (duration <= 0) break;
    const estimatedBytes = Math.ceil((duration * options.bitrateKbps * 1000) / 8);
    if (estimatedBytes > options.maxClipBytes) {
      throw new Error(
        `${kind} clip at ${options.bitrateKbps}kbps is ${estimatedBytes} bytes, exceeding ${options.maxClipBytes} byte limit`
      );
    }
    clips.push({
      clipIndex,
      startSeconds: start,
      endSeconds: end,
      durationSeconds: duration,
      estimatedBytes,
    });
    clipIndex++;
    start = end;
  }

  const requests: PlannedMediaRequest[] = [];
  let currentClips: PlannedMediaClip[] = [];
  let currentBytes = 0;

  const flush = () => {
    if (currentClips.length === 0) return;
    const mediaTokens = Math.ceil(
      (currentClips.reduce((sum, clip) => sum + clip.durationSeconds, 0) / 60) *
        options.tokensPerMinute
    );
    const estimatedTokens = mediaTokens + Math.ceil(options.promptTokensPerRequest);
    if (estimatedTokens > CLEF_OMNI_MEDIA_LIMITS.maxContextTokens) {
      throw new Error(
        `${kind} request estimated ${estimatedTokens} tokens exceeds ${CLEF_OMNI_MEDIA_LIMITS.maxContextTokens} token context limit`
      );
    }
    requests.push({
      requestIndex: requests.length,
      kind,
      clips: currentClips,
      totalBytes: currentBytes,
      estimatedTokens,
    });
    currentClips = [];
    currentBytes = 0;
  };

  for (const clip of clips) {
    if (
      currentClips.length >= maxClips ||
      (currentClips.length > 0 &&
        currentBytes + clip.estimatedBytes > options.maxTotalBytes)
    ) {
      flush();
    }
    currentClips.push(clip);
    currentBytes += clip.estimatedBytes;
  }
  flush();

  return requests;
}

/** Plans <=300s audio clips packed into requests that respect Clef-omni limits. */
export function planAudioRequests(
  durationSeconds: number,
  options: MediaPlanOptions & { clipSeconds?: number; bitrateKbps?: number } = {}
): PlannedMediaRequest[] {
  const clipSeconds = options.clipSeconds ?? 300;
  return planMediaRequests(durationSeconds, "audio", {
    clipSeconds,
    maxClipSeconds: CLEF_OMNI_MEDIA_LIMITS.maxAudioClipSeconds,
    bitrateKbps: options.bitrateKbps ?? 64,
    promptTokensPerRequest: options.promptTokensPerRequest ?? 500,
    maxClipsPerRequest: options.maxClipsPerRequest ?? CLEF_OMNI_MEDIA_LIMITS.maxAudioClipsPerRequest,
    maxClips: CLEF_OMNI_MEDIA_LIMITS.maxAudioClipsPerRequest,
    maxClipBytes: CLEF_OMNI_MEDIA_LIMITS.maxAudioClipBytes,
    maxTotalBytes: CLEF_OMNI_MEDIA_LIMITS.maxTotalMediaBytes,
    tokensPerMinute: CLEF_OMNI_MEDIA_LIMITS.audioTokensPerMinute,
  });
}

/** Plans <=60s video clips packed into requests that respect Clef-omni limits. */
export function planVideoRequests(
  durationSeconds: number,
  options: MediaPlanOptions & {
    clipSeconds?: number;
    bitrateKbps?: number;
    resolution?: "480p" | "max";
  } = {}
): PlannedMediaRequest[] {
  const clipSeconds = options.clipSeconds ?? 60;
  const videoTokensPerMinute =
    options.resolution === "max"
      ? CLEF_OMNI_MEDIA_LIMITS.videoTokensPerMinuteMax
      : CLEF_OMNI_MEDIA_LIMITS.videoTokensPerMinute480p;
  return planMediaRequests(durationSeconds, "video", {
    clipSeconds,
    maxClipSeconds: CLEF_OMNI_MEDIA_LIMITS.maxVideoClipSeconds,
    bitrateKbps: options.bitrateKbps ?? 800,
    promptTokensPerRequest: options.promptTokensPerRequest ?? 1_000,
    maxClipsPerRequest: options.maxClipsPerRequest ?? CLEF_OMNI_MEDIA_LIMITS.maxVideoClipsPerRequest,
    maxClips: CLEF_OMNI_MEDIA_LIMITS.maxVideoClipsPerRequest,
    maxClipBytes: CLEF_OMNI_MEDIA_LIMITS.maxVideoClipBytes,
    maxTotalBytes: CLEF_OMNI_MEDIA_LIMITS.maxTotalMediaBytes,
    tokensPerMinute:
      videoTokensPerMinute + CLEF_OMNI_MEDIA_LIMITS.videoAudioTokensPerMinute,
  });
}

export type ShadowJob =
  | "audio_quality"
  | "video_quality"
  | "content_audio"
  | "content_text";

/**
 * One model's probability that a specific typed question is true. Decision
 * models return probabilities, not free text; they are not a replacement for
 * transcript generation or extraction.
 */
export type ModelSignal = {
  checkId: string;
  job: ShadowJob;
  model: string;
  probability: number;
  latencyMs?: number;
};

/** Proposed operating point for shadow review-queue suggestions; tune on fixtures. */
export type ShadowThresholds = {
  positiveThreshold: number;
  negativeThreshold: number;
};

export const PROPOSED_SHADOW_THRESHOLDS: ShadowThresholds = {
  positiveThreshold: 0.85,
  negativeThreshold: 0.15,
};

function validateThresholds(thresholds: ShadowThresholds): void {
  const { positiveThreshold, negativeThreshold } = thresholds;
  if (
    !Number.isFinite(positiveThreshold) ||
    !Number.isFinite(negativeThreshold) ||
    negativeThreshold < 0 ||
    positiveThreshold > 1 ||
    negativeThreshold >= positiveThreshold
  ) {
    throw new Error(
      "thresholds must satisfy 0 <= negativeThreshold < positiveThreshold <= 1"
    );
  }
}

export type ShadowVerdict = "flag" | "clear" | "uncertain";

export type ShadowModelDecision = {
  checkId: string;
  job: ShadowJob;
  model: string;
  probability: number;
  verdict: ShadowVerdict;
  requiresHumanReview: boolean;
  reason: string;
};

export function classifyModelSignal(
  signal: ModelSignal,
  thresholds: ShadowThresholds = PROPOSED_SHADOW_THRESHOLDS
): ShadowModelDecision {
  validateThresholds(thresholds);
  if (
    !Number.isFinite(signal.probability) ||
    signal.probability < 0 ||
    signal.probability > 1
  ) {
    throw new Error(`probability for ${signal.checkId} must be between 0 and 1`);
  }
  let verdict: ShadowVerdict;
  let reason: string;
  if (signal.probability >= thresholds.positiveThreshold) {
    verdict = "flag";
    reason = `probability ${signal.probability.toFixed(3)} >= positive threshold ${thresholds.positiveThreshold}`;
  } else if (signal.probability <= thresholds.negativeThreshold) {
    verdict = "clear";
    reason = `probability ${signal.probability.toFixed(3)} <= negative threshold ${thresholds.negativeThreshold}`;
  } else {
    verdict = "uncertain";
    reason = `probability ${signal.probability.toFixed(3)} is in the uncertain band (${thresholds.negativeThreshold}, ${thresholds.positiveThreshold})`;
  }
  return {
    checkId: signal.checkId,
    job: signal.job,
    model: signal.model,
    probability: signal.probability,
    verdict,
    requiresHumanReview: verdict !== "clear",
    reason,
  };
}

export type ShadowReviewItem = {
  source: "metadata" | "model";
  checkId: string;
  reason: string;
  probability?: number;
  verdict?: ShadowVerdict;
};

export type ShadowQaReport = {
  mode: "shadow";
  sessionId: string;
  generatedAt: number;
  metadataChecks: MetadataCheckResult[];
  modelDecisions: ShadowModelDecision[];
  reviewQueue: ShadowReviewItem[];
  /** Shadow outputs can never trigger actions, writes, or alerts. */
  actionsTaken: readonly [];
  writesPerformed: 0;
  alertsEmitted: 0;
};

export function evaluateShadowRecording(
  input: ShadowRecordingInput,
  signals: readonly ModelSignal[],
  thresholds: ShadowThresholds = PROPOSED_SHADOW_THRESHOLDS
): ShadowQaReport {
  const metadataChecks = runRecordingMetadataChecks(input);
  const modelDecisions = signals.map((signal) =>
    classifyModelSignal(signal, thresholds)
  );
  const reviewQueue: ShadowReviewItem[] = [];
  for (const check of metadataChecks) {
    if (check.outcome === "fail" || check.outcome === "warn") {
      reviewQueue.push({
        source: "metadata",
        checkId: check.checkId,
        reason: `${check.outcome}: ${check.detail}`,
      });
    }
  }
  for (const decision of modelDecisions) {
    if (decision.requiresHumanReview) {
      reviewQueue.push({
        source: "model",
        checkId: decision.checkId,
        reason: `${decision.verdict}: ${decision.reason}`,
        probability: decision.probability,
        verdict: decision.verdict,
      });
    }
  }
  return {
    mode: "shadow",
    sessionId: input.sessionId,
    generatedAt: input.now,
    metadataChecks,
    modelDecisions,
    reviewQueue,
    actionsTaken: [],
    writesPerformed: 0,
    alertsEmitted: 0,
  };
}

export type ShadowHarnessCase = {
  caseId: string;
  input: ShadowRecordingInput;
  expectedMetadata?: Record<string, MetadataCheckOutcome>;
  expectedSignals?: Record<string, { expectedPositive: boolean }>;
};

export type ShadowAdapter = (
  input: ShadowRecordingInput,
  caseId: string
) => ModelSignal[] | Promise<ModelSignal[]>;

export type ShadowHarnessRecord = {
  caseId: string;
  report: ShadowQaReport;
  signals: ModelSignal[];
  metadataMismatches: string[];
  adapterError?: string;
  latencyMs: number;
};

export type ShadowMetrics = {
  labeledPredictions: number;
  truePositives: number;
  falsePositives: number;
  trueNegatives: number;
  falseNegatives: number;
  missingPredictions: number;
  uncertainCount: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  falsePositiveRate: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
};

function roundMetric(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function nearestRankLatency(sorted: number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1)
  );
  return sorted[index];
}

export function computeShadowMetrics(
  records: readonly ShadowHarnessRecord[],
  expectedByCase: ReadonlyMap<string, Record<string, { expectedPositive: boolean }>>,
  thresholds: ShadowThresholds = PROPOSED_SHADOW_THRESHOLDS
): ShadowMetrics {
  let labeledPredictions = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  let missingPredictions = 0;
  let uncertainCount = 0;

  for (const record of records) {
    const expected = expectedByCase.get(record.caseId);
    if (!expected) continue;
    for (const [checkId, label] of Object.entries(expected)) {
      labeledPredictions++;
      const signal = record.signals.find((item) => item.checkId === checkId);
      if (!signal) {
        missingPredictions++;
        if (label.expectedPositive) falseNegatives++;
        else falsePositives++;
        continue;
      }
      const decision = classifyModelSignal(signal, thresholds);
      if (decision.verdict === "uncertain") uncertainCount++;
      const predictedPositive = decision.requiresHumanReview;
      if (label.expectedPositive && predictedPositive) truePositives++;
      else if (label.expectedPositive && !predictedPositive) falseNegatives++;
      else if (!label.expectedPositive && predictedPositive) falsePositives++;
      else trueNegatives++;
    }
  }

  const precision =
    truePositives + falsePositives === 0
      ? null
      : roundMetric(truePositives / (truePositives + falsePositives));
  const recall =
    truePositives + falseNegatives === 0
      ? null
      : roundMetric(truePositives / (truePositives + falseNegatives));
  const f1 =
    precision === null || recall === null || precision + recall === 0
      ? null
      : roundMetric((2 * precision * recall) / (precision + recall));
  const falsePositiveRate =
    falsePositives + trueNegatives === 0
      ? null
      : roundMetric(falsePositives / (falsePositives + trueNegatives));

  const latencies = records
    .map((record) => record.latencyMs)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);

  return {
    labeledPredictions,
    truePositives,
    falsePositives,
    trueNegatives,
    falseNegatives,
    missingPredictions,
    uncertainCount,
    precision,
    recall,
    f1,
    falsePositiveRate,
    latencyP50Ms: nearestRankLatency(latencies, 50),
    latencyP95Ms: nearestRankLatency(latencies, 95),
  };
}

/**
 * Runs cases through an injected adapter and returns shadow reports + metrics.
 * The adapter is injected so tests use offline fakes; live vendor adapters are
 * blocked on approval and never imported here. An adapter failure is recorded
 * and fails open to metadata-only shadow output — it never blocks playback,
 * notifications, transfer or retention.
 */
export async function runShadowHarness(
  cases: readonly ShadowHarnessCase[],
  adapter: ShadowAdapter,
  thresholds: ShadowThresholds = PROPOSED_SHADOW_THRESHOLDS
): Promise<{ mode: "shadow"; records: ShadowHarnessRecord[]; metrics: ShadowMetrics }> {
  validateThresholds(thresholds);
  const records: ShadowHarnessRecord[] = [];
  const expectedByCase = new Map<
    string,
    Record<string, { expectedPositive: boolean }>
  >();

  for (const testCase of cases) {
    if (testCase.expectedSignals) {
      expectedByCase.set(testCase.caseId, testCase.expectedSignals);
    }
    const startedAt = Date.now();
    let signals: ModelSignal[] = [];
    let adapterError: string | undefined;
    try {
      signals = [...(await adapter(testCase.input, testCase.caseId))];
    } catch (error) {
      adapterError = error instanceof Error ? error.message : String(error);
    }
    const latencyMs = Date.now() - startedAt;
    const report = evaluateShadowRecording(testCase.input, signals, thresholds);
    const metadataMismatches: string[] = [];
    for (const [checkId, expectedOutcome] of Object.entries(
      testCase.expectedMetadata ?? {}
    )) {
      const actual = report.metadataChecks.find(
        (check) => check.checkId === checkId
      );
      if (!actual || actual.outcome !== expectedOutcome) {
        metadataMismatches.push(
          `${checkId}: expected ${expectedOutcome}, got ${actual?.outcome ?? "missing"}`
        );
      }
    }
    records.push({
      caseId: testCase.caseId,
      report,
      signals,
      metadataMismatches,
      adapterError,
      latencyMs,
    });
  }

  return {
    mode: "shadow",
    records,
    metrics: computeShadowMetrics(records, expectedByCase, thresholds),
  };
}
