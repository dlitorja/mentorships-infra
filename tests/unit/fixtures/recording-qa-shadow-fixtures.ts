import type {
  ModelSignal,
  ShadowHarnessCase,
  ShadowRecordingInput,
} from "../../../src/trigger/lib/recording-qa-shadow";

const NOW = 1_800_000_000_000;
const FUTURE = NOW + 30 * 24 * 60 * 60 * 1000;

function readyInput(
  overrides: Partial<ShadowRecordingInput> = {}
): ShadowRecordingInput {
  return {
    sessionId: "synthetic-session-001",
    recordingTransferStatus: "ready",
    recordingUrl: "recordings/synthetic-session-001/synthetic-rec-1.mp4",
    recordingExpiresAt: FUTURE,
    recordingDurationSeconds: 600,
    recordingConsent: true,
    instructorRecordingConsent: true,
    studentRecordingConsent: true,
    recordingDailyCleanupStatus: "done",
    objectProbe: {
      exists: true,
      bytes: 12_000_000,
      probedDurationSeconds: 603,
    },
    now: NOW,
    ...overrides,
  };
}

export const metadataFixtures: ShadowHarnessCase[] = [
  {
    caseId: "metadata-clean",
    input: readyInput(),
    expectedMetadata: {
      artifact_ready: "pass",
      object_key_namespace: "pass",
      consent_alignment: "pass",
      duration_consistency: "pass",
      retention_schedule: "pass",
      daily_cleanup_status: "pass",
    },
  },
  {
    caseId: "metadata-missing-object",
    input: readyInput({
      objectProbe: { exists: false, bytes: 0, probedDurationSeconds: 600 },
    }),
    expectedMetadata: {
      artifact_ready: "fail",
      object_key_namespace: "pass",
      consent_alignment: "pass",
    },
  },
  {
    caseId: "metadata-zero-bytes",
    input: readyInput({
      objectProbe: { exists: true, bytes: 0, probedDurationSeconds: 600 },
    }),
    expectedMetadata: { artifact_ready: "fail" },
  },
  {
    caseId: "metadata-no-probe",
    input: readyInput({ objectProbe: undefined }),
    expectedMetadata: {
      artifact_ready: "warn",
      duration_consistency: "skip",
      retention_schedule: "pass",
    },
  },
  {
    caseId: "metadata-bad-key",
    input: readyInput({
      recordingUrl: "workspace/synthetic-session-001/rec.mp4",
    }),
    expectedMetadata: {
      artifact_ready: "fail",
      object_key_namespace: "fail",
    },
  },
  {
    caseId: "metadata-consent-false",
    input: readyInput({
      recordingConsent: false,
      studentRecordingConsent: false,
    }),
    expectedMetadata: { consent_alignment: "fail" },
  },
  {
    caseId: "metadata-per-party-consent-false",
    input: readyInput({
      recordingConsent: true,
      instructorRecordingConsent: false,
      studentRecordingConsent: true,
    }),
    expectedMetadata: { consent_alignment: "fail" },
  },
  {
    caseId: "metadata-duration-mismatch",
    input: readyInput({
      objectProbe: {
        exists: true,
        bytes: 12_000_000,
        probedDurationSeconds: 480,
      },
    }),
    expectedMetadata: { duration_consistency: "fail" },
  },
  {
    caseId: "metadata-duration-missing",
    input: readyInput({ recordingDurationSeconds: undefined }),
    expectedMetadata: { duration_consistency: "warn" },
  },
  {
    caseId: "metadata-retention-expired",
    input: readyInput({ recordingExpiresAt: NOW - 1 }),
    expectedMetadata: { retention_schedule: "fail" },
  },
  {
    caseId: "metadata-retention-missing",
    input: readyInput({ recordingExpiresAt: undefined }),
    expectedMetadata: { retention_schedule: "warn" },
  },
  {
    caseId: "metadata-cleanup-failed",
    input: readyInput({ recordingDailyCleanupStatus: "failed" }),
    expectedMetadata: { daily_cleanup_status: "warn" },
  },
  {
    caseId: "metadata-cleanup-legacy",
    input: readyInput({ recordingDailyCleanupStatus: undefined }),
    expectedMetadata: { daily_cleanup_status: "skip" },
  },
  {
    caseId: "metadata-not-ready",
    input: readyInput({
      recordingTransferStatus: "uploading",
      recordingUrl: undefined,
      recordingConsent: false,
      recordingDailyCleanupStatus: undefined,
      objectProbe: undefined,
    }),
    expectedMetadata: {
      artifact_ready: "skip",
      object_key_namespace: "skip",
      consent_alignment: "skip",
      duration_consistency: "skip",
      retention_schedule: "skip",
      daily_cleanup_status: "skip",
    },
  },
];

type ModelFixture = ShadowHarnessCase & {
  signals: ModelSignal[];
};

export const modelFixtures: ModelFixture[] = [
  {
    caseId: "model-clear",
    input: readyInput({
      sessionId: "synthetic-session-model-clear",
      recordingUrl: "recordings/synthetic-session-model-clear/rec.mp4",
    }),
    expectedSignals: { one_way_audio: { expectedPositive: false } },
    signals: [
      {
        checkId: "one_way_audio",
        job: "audio_quality",
        model: "clef-omni",
        probability: 0.05,
      },
    ],
  },
  {
    caseId: "model-silence-flag",
    input: readyInput({
      sessionId: "synthetic-session-model-silence",
      recordingUrl: "recordings/synthetic-session-model-silence/rec.mp4",
    }),
    expectedSignals: { audio_missing: { expectedPositive: true } },
    signals: [
      {
        checkId: "audio_missing",
        job: "audio_quality",
        model: "clef-omni",
        probability: 0.97,
      },
    ],
  },
  {
    caseId: "model-uncertain",
    input: readyInput({
      sessionId: "synthetic-session-model-uncertain",
      recordingUrl: "recordings/synthetic-session-model-uncertain/rec.mp4",
    }),
    expectedSignals: { content_policy_violation: { expectedPositive: true } },
    signals: [
      {
        checkId: "content_policy_violation",
        job: "content_text",
        model: "mammoth-1",
        probability: 0.5,
      },
    ],
  },
  {
    caseId: "model-false-positive",
    input: readyInput({
      sessionId: "synthetic-session-model-fp",
      recordingUrl: "recordings/synthetic-session-model-fp/rec.mp4",
    }),
    expectedSignals: { video_black: { expectedPositive: false } },
    signals: [
      {
        checkId: "video_black",
        job: "video_quality",
        model: "clef-omni",
        probability: 0.9,
      },
    ],
  },
  {
    caseId: "model-missing-signal",
    input: readyInput({
      sessionId: "synthetic-session-model-missing",
      recordingUrl: "recordings/synthetic-session-model-missing/rec.mp4",
    }),
    expectedSignals: { audio_clipping: { expectedPositive: true } },
    signals: [],
  },
];
