import type {
  AudioAnalysis,
  FfprobeResult,
  RecordingHealthMetadata,
  VideoAnalysis,
} from "../../../src/trigger/lib/recording-health";

export const HEALTH_NOW = 1_800_000_000_000;
export const FUTURE_EXPIRY = HEALTH_NOW + 30 * 24 * 60 * 60 * 1000;

export function syntheticMetadata(
  overrides: Partial<RecordingHealthMetadata> = {}
): RecordingHealthMetadata {
  return {
    sessionId: "synthetic-session-health-001",
    recordingUrl: "recordings/synthetic-session-health-001/synthetic-rec.mp4",
    recordingTransferStatus: "ready",
    recordingExpiresAt: FUTURE_EXPIRY,
    recordingDurationSeconds: 600,
    recordingDailyCleanupStatus: "done",
    now: HEALTH_NOW,
    ...overrides,
  };
}

export const HEALTHY_PROBE: FfprobeResult = {
  formatName: "mov,mp4,m4a,3gp,3g2,mj2",
  durationSeconds: 600,
  streams: [
    {
      type: "video",
      codec: "h264",
      width: 1280,
      height: 720,
      frameRate: 30,
    },
    {
      type: "audio",
      codec: "aac",
      channels: 2,
      sampleRate: 48000,
    },
  ],
};

export const HEALTHY_AUDIO: AudioAnalysis = {
  durationSeconds: 600,
  silenceSeconds: 5,
  maxVolumeDb: -3,
  meanVolumeDb: -20,
  clippedSampleCount: 0,
  totalSampleCount: 1_000_000,
};

export const HEALTHY_VIDEO: VideoAnalysis = {
  durationSeconds: 600,
  blackSeconds: 0,
  freezeSeconds: 0,
};

export const CORRUPT_PROBES: Array<{
  label: string;
  probe: FfprobeResult;
  expectedFailure: string;
}> = [
  {
    label: "missing-container",
    probe: { durationSeconds: 600, streams: HEALTHY_PROBE.streams },
    expectedFailure: "missing container format",
  },
  {
    label: "zero-duration",
    probe: { ...HEALTHY_PROBE, durationSeconds: 0 },
    expectedFailure: "invalid duration",
  },
  {
    label: "no-streams",
    probe: { formatName: "mov,mp4", durationSeconds: 600, streams: [] },
    expectedFailure: "no streams",
  },
];
