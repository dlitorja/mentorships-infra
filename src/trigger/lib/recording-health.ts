/**
 * B2 recording health check (Tech Queue #52 simplified scope).
 *
 * Verifies an already-transferred call recording end-to-end without any
 * external AI/vendor integration:
 *   - metadata/retention/Daily-cleanup consistency
 *   - B2 HEAD (exists, non-empty, content type)
 *   - signed playback URL + HTTP Range behavior
 *   - FFprobe container/streams/codecs/resolution/frame rate/channels/sample rate
 *   - probed duration vs Convex recordingDurationSeconds
 *   - beginning/middle/end decode samples
 *   - audio silence/clipping
 *   - black/frozen video checks that treat camera-off/screen-share as
 *     non-failing review signals
 *
 * All side effects are dependency-injected so synthetic/corrupt fixtures run
 * offline. This module never reads secrets, sends alerts by itself, or writes
 * to production; the runner calls the optional injected alert sender ONLY when
 * at least one check has outcome "fail". Temporary media must be removed in a
 * finally/cleanup path; cleanup failures become a failed check and can trigger
 * the failure-only alert.
 */

export const DURATION_TOLERANCE = {
  minSeconds: 5,
  ratio: 0.05,
} as const;

/**
 * Proposed repo-consistent duration tolerance: abs(probed - row) must be
 * <= max(5s, 5% of row duration). Daily's webhook duration is integer seconds
 * and MP4/stream metadata can round by a short amount; 5s covers short clips,
 * while 5% scales for long calls. No existing duration-specific tolerance was
 * found in the repo, so this rule is explicit and easy to tune.
 */
export function getDurationToleranceSeconds(metadataDurationSeconds: number): number {
  return Math.max(
    DURATION_TOLERANCE.minSeconds,
    metadataDurationSeconds * DURATION_TOLERANCE.ratio
  );
}

export const RECORDING_HEALTH_THRESHOLDS = {
  /** Only probe the first KiB with Range; enough to prove range behavior. */
  rangeProbeBytes: 1024,
  /**
   * Matches convex/audit/recordingRetentionAudit.ts: an expired ready row is
   * allowed a 24h cleanup window before it is a retention failure.
   */
  retentionOverdueFailMs: 24 * 60 * 60 * 1000,
  /**
   * Matches convex/audit/recordingTransferAudit.ts PENDING_STUCK_MS: a Daily
   * cleanup still pending after 10 min is stuck.
   */
  dailyCleanupPendingStuckMs: 10 * 60 * 1000,
  /** Audio thresholds (dBFS). */
  silentMaxVolumeDb: -60,
  quietMeanVolumeDb: -45,
  mostlySilentRatio: 0.8,
  /** Clipped samples / total decoded samples. */
  clippedFailRatio: 0.01,
  clippedWarnRatio: 0.001,
  /**
   * Black/static ratios are review warnings, never failures: camera-off and
   * screen-share/slide recordings are valid call recordings.
   */
  videoReviewRatio: 0.5,
} as const;

export const DECODE_SAMPLE_SECONDS = 2;

export type HealthCheckOutcome = "pass" | "warn" | "fail";

export type HealthCheckResult = {
  id: string;
  outcome: HealthCheckOutcome;
  reason: string;
};

export type RecordingHealthStatus = "pass" | "warn" | "fail";

export type RecordingHealthMetadata = {
  sessionId: string;
  recordingUrl?: string;
  recordingTransferStatus?: string;
  recordingExpiresAt?: number;
  recordingDurationSeconds?: number;
  recordingDailyCleanupStatus?: string;
  recordingDailyCleanupUpdatedAt?: number;
  now: number;
};

export type B2HeadResult = {
  exists: boolean;
  size?: number;
  contentType?: string;
};

export type RangeProbeResult = {
  status: number;
  headers: Record<string, string | undefined>;
  bytesRead: number;
};

export type FfprobeStream = {
  type?: string;
  codec?: string;
  width?: number;
  height?: number;
  frameRate?: number;
  channels?: number;
  sampleRate?: number;
};

export type FfprobeResult = {
  formatName?: string;
  durationSeconds?: number;
  streams: FfprobeStream[];
};

export type DecodeSamplePoint = {
  label: "full" | "start" | "middle" | "end";
  startSeconds: number;
  durationSeconds: number;
};

export type DecodeSampleResult = DecodeSamplePoint & {
  ok: boolean;
  error?: string;
};

export type AudioAnalysis = {
  durationSeconds?: number;
  silenceSeconds: number;
  maxVolumeDb: number | null;
  meanVolumeDb: number | null;
  clippedSampleCount: number;
  totalSampleCount: number;
};

export type VideoAnalysis = {
  durationSeconds?: number;
  blackSeconds: number;
  freezeSeconds: number;
};

export type HealthAlertResult = "sent" | "skipped" | "failed";

export type RecordingHealthFailureAlert = {
  sessionId: string;
  failedChecks: HealthCheckResult[];
  warningCount: number;
  checkedAt: number;
};

export type HealthLogger = {
  info: (message: string, context?: Record<string, unknown>) => void;
  warn?: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
};

export type RecordingHealthDeps = {
  getObjectHead: (key: string) => Promise<B2HeadResult | null>;
  getSignedPlaybackUrl: (key: string, contentType: string) => Promise<string>;
  fetchRange: (url: string, rangeHeader: string) => Promise<RangeProbeResult>;
  createTempDir: () => Promise<string>;
  removeTempDir: (dir: string) => Promise<void>;
  downloadToTempFile: (params: {
    url: string;
    destDir: string;
    expectedSize?: number;
  }) => Promise<{ filePath: string }>;
  probe: (filePath: string) => Promise<FfprobeResult>;
  decodeSample: (
    filePath: string,
    point: DecodeSamplePoint
  ) => Promise<{ ok: boolean; error?: string }>;
  analyzeAudio: (
    filePath: string,
    durationSeconds: number
  ) => Promise<AudioAnalysis>;
  analyzeVideo: (
    filePath: string,
    durationSeconds: number
  ) => Promise<VideoAnalysis>;
  /** Called only when status === "fail". Tests inject a fake; production wiring needs separate approval. */
  sendFailureAlert?: (
    payload: RecordingHealthFailureAlert
  ) => Promise<HealthAlertResult>;
  log?: HealthLogger;
};

export type RecordingHealthResult = {
  sessionId: string;
  status: RecordingHealthStatus;
  checkedAt: number;
  checks: HealthCheckResult[];
  failures: HealthCheckResult[];
  warnings: HealthCheckResult[];
  alert: {
    attempted: boolean;
    status: "not_needed" | "sent" | "skipped" | "failed";
    error?: string;
  };
};

function formatSeconds(value: number): string {
  return `${Math.round(value * 100) / 100}s`;
}

function formatDb(value: number): string {
  return `${Math.round(value * 100) / 100} dB`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function headerValue(
  headers: Record<string, string | undefined>,
  name: string
): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

/** Plans beginning/middle/end decode samples; short clips collapse safely. */
export function planDecodeSamplePoints(
  durationSeconds: number,
  sampleSeconds: number = DECODE_SAMPLE_SECONDS
): DecodeSamplePoint[] {
  if (
    !Number.isFinite(durationSeconds) ||
    !Number.isFinite(sampleSeconds) ||
    durationSeconds <= 0 ||
    sampleSeconds <= 0
  ) {
    return [];
  }
  if (durationSeconds <= sampleSeconds) {
    return [
      {
        label: "full",
        startSeconds: 0,
        durationSeconds,
      },
    ];
  }

  const length = Math.min(sampleSeconds, durationSeconds);
  const candidates: DecodeSamplePoint[] = [
    { label: "start", startSeconds: 0, durationSeconds: length },
    {
      label: "middle",
      startSeconds: Math.max(0, durationSeconds / 2 - length / 2),
      durationSeconds: length,
    },
    {
      label: "end",
      startSeconds: Math.max(0, durationSeconds - length),
      durationSeconds: length,
    },
  ];

  const seen = new Set<string>();
  const points: DecodeSamplePoint[] = [];
  for (const candidate of candidates) {
    const start = Math.max(
      0,
      Math.min(durationSeconds - length, candidate.startSeconds)
    );
    const key = `${start.toFixed(3)}:${length.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    points.push({
      label: candidate.label,
      startSeconds: start,
      durationSeconds: length,
    });
  }
  return points;
}

function evaluateVideoStream(probe: FfprobeResult): HealthCheckResult {
  const video = probe.streams.find((stream): boolean => stream.type === "video");
  if (!video) {
    return {
      id: "video_stream",
      outcome: "warn",
      reason: "no video stream (audio-only recording possible; not failed)",
    };
  }
  if (!video.codec) {
    return {
      id: "video_stream",
      outcome: "fail",
      reason: "video stream is missing codec metadata",
    };
  }
  if (!video.width || !video.height || video.width <= 0 || video.height <= 0) {
    return {
      id: "video_stream",
      outcome: "fail",
      reason: `video codec=${video.codec} is missing positive resolution`,
    };
  }
  if (!video.frameRate || !Number.isFinite(video.frameRate) || video.frameRate <= 0) {
    return {
      id: "video_stream",
      outcome: "fail",
      reason: `video codec=${video.codec} ${video.width}x${video.height} is missing positive frame rate`,
    };
  }
  return {
    id: "video_stream",
    outcome: "pass",
    reason: `video codec=${video.codec} ${video.width}x${video.height} @ ${Math.round(video.frameRate * 100) / 100} fps`,
  };
}

function evaluateAudioStream(probe: FfprobeResult): HealthCheckResult {
  const audio = probe.streams.find((stream): boolean => stream.type === "audio");
  if (!audio) {
    return {
      id: "audio_stream",
      outcome: "fail",
      reason: "no audio stream in recording",
    };
  }
  if (!audio.codec) {
    return {
      id: "audio_stream",
      outcome: "fail",
      reason: "audio stream is missing codec metadata",
    };
  }
  if (!audio.channels || audio.channels <= 0) {
    return {
      id: "audio_stream",
      outcome: "fail",
      reason: `audio codec=${audio.codec} is missing positive channel count`,
    };
  }
  if (!audio.sampleRate || !Number.isFinite(audio.sampleRate) || audio.sampleRate <= 0) {
    return {
      id: "audio_stream",
      outcome: "fail",
      reason: `audio codec=${audio.codec} is missing positive sample rate`,
    };
  }
  return {
    id: "audio_stream",
    outcome: "pass",
    reason: `audio codec=${audio.codec} channels=${audio.channels} sampleRate=${audio.sampleRate}Hz`,
  };
}

function evaluateDurationConsistency(
  metadata: RecordingHealthMetadata,
  probe: FfprobeResult
): HealthCheckResult {
  const probed = probe.durationSeconds;
  if (!probed || !Number.isFinite(probed) || probed <= 0) {
    return {
      id: "duration_consistency",
      outcome: "fail",
      reason: "probed duration is missing or non-positive",
    };
  }
  const rowDuration = metadata.recordingDurationSeconds;
  if (!rowDuration || !Number.isFinite(rowDuration) || rowDuration <= 0) {
    return {
      id: "duration_consistency",
      outcome: "warn",
      reason: `probed ${formatSeconds(probed)} but row has no positive recordingDurationSeconds`,
    };
  }
  const tolerance = getDurationToleranceSeconds(rowDuration);
  const delta = Math.abs(probed - rowDuration);
  if (delta > tolerance) {
    return {
      id: "duration_consistency",
      outcome: "fail",
      reason: `probed ${formatSeconds(probed)} differs from row ${formatSeconds(rowDuration)} by ${formatSeconds(delta)} (tolerance ${formatSeconds(tolerance)})`,
    };
  }
  return {
    id: "duration_consistency",
    outcome: "pass",
    reason: `probed ${formatSeconds(probed)} matches row ${formatSeconds(rowDuration)} within ${formatSeconds(tolerance)}`,
  };
}

export function evaluateAudioSilence(
  analysis: AudioAnalysis,
  fallbackDurationSeconds: number
): HealthCheckResult {
  const maxVolumeDb = analysis.maxVolumeDb;
  if (maxVolumeDb === null || !Number.isFinite(maxVolumeDb)) {
    return {
      id: "audio_silence",
      outcome: "fail",
      reason: "audio max volume unavailable (no decodable audio samples)",
    };
  }
  const duration =
    analysis.durationSeconds && analysis.durationSeconds > 0
      ? analysis.durationSeconds
      : fallbackDurationSeconds;
  const silenceRatio =
    duration > 0
      ? Math.max(0, Math.min(1, analysis.silenceSeconds / duration)): 0;

  if (maxVolumeDb <= RECORDING_HEALTH_THRESHOLDS.silentMaxVolumeDb) {
    return {
      id: "audio_silence",
      outcome: "fail",
      reason: `max volume ${formatDb(maxVolumeDb)} is at/below ${formatDb(RECORDING_HEALTH_THRESHOLDS.silentMaxVolumeDb)} (silent audio)`,
    };
  }
  const notes: string[] = [];
  if (silenceRatio >= RECORDING_HEALTH_THRESHOLDS.mostlySilentRatio) {
    notes.push(
      `silence covers ${Math.round(silenceRatio * 100)}% (threshold ${Math.round(RECORDING_HEALTH_THRESHOLDS.mostlySilentRatio * 100)}%)`
    );
  }
  if (
    analysis.meanVolumeDb !== null &&
    Number.isFinite(analysis.meanVolumeDb) &&
    analysis.meanVolumeDb <= RECORDING_HEALTH_THRESHOLDS.quietMeanVolumeDb
  ) {
    notes.push(
      `mean volume ${formatDb(analysis.meanVolumeDb)} is very quiet (threshold ${formatDb(RECORDING_HEALTH_THRESHOLDS.quietMeanVolumeDb)})`
    );
  }
  if (notes.length > 0) {
    return {
      id: "audio_silence",
      outcome: "warn",
      reason: notes.join("; "),
    };
  }
  return {
    id: "audio_silence",
    outcome: "pass",
    reason: `max ${formatDb(maxVolumeDb)}, mean ${analysis.meanVolumeDb === null ? "n/a" : formatDb(analysis.meanVolumeDb)}, silence ${Math.round(silenceRatio * 100)}%`,
  };
}

export function evaluateAudioClipping(analysis: AudioAnalysis): HealthCheckResult {
  if (!Number.isFinite(analysis.totalSampleCount) || analysis.totalSampleCount <= 0) {
    return {
      id: "audio_clipping",
      outcome: "fail",
      reason: "no decoded audio sample count available for clipping check",
    };
  }
  const clipped = Math.max(0, analysis.clippedSampleCount);
  const ratio = Math.min(1, clipped / analysis.totalSampleCount);
  if (ratio >= RECORDING_HEALTH_THRESHOLDS.clippedFailRatio) {
    return {
      id: "audio_clipping",
      outcome: "fail",
      reason: `clipped samples ${clipped}/${analysis.totalSampleCount} (${(ratio * 100).toFixed(2)}%) >= ${(RECORDING_HEALTH_THRESHOLDS.clippedFailRatio * 100).toFixed(1)}%`,
    };
  }
  if (ratio >= RECORDING_HEALTH_THRESHOLDS.clippedWarnRatio) {
    return {
      id: "audio_clipping",
      outcome: "warn",
      reason: `clipped samples ${clipped}/${analysis.totalSampleCount} (${(ratio * 100).toFixed(2)}%) exceeds warning threshold`,
    };
  }
  return {
    id: "audio_clipping",
    outcome: "pass",
    reason: `clipping within tolerance (${clipped}/${analysis.totalSampleCount} samples)`,
  };
}

export function evaluateVideoBlack(
  analysis: VideoAnalysis,
  fallbackDurationSeconds: number
): HealthCheckResult {
  const duration =
    analysis.durationSeconds && analysis.durationSeconds > 0
      ? analysis.durationSeconds
      : fallbackDurationSeconds;
  const ratio =
    duration > 0
      ? Math.max(0, Math.min(1, analysis.blackSeconds / duration)): 0;
  if (ratio >= RECORDING_HEALTH_THRESHOLDS.videoReviewRatio) {
    return {
      id: "video_black",
      outcome: "warn",
      reason: `video is ${Math.round(ratio * 100)}% black; camera-off/black video is valid, review only (not a failure)`,
    };
  }
  return {
    id: "video_black",
    outcome: "pass",
    reason: `black frames ${Math.round(ratio * 100)}%`,
  };
}

export function evaluateVideoFrozen(
  analysis: VideoAnalysis,
  fallbackDurationSeconds: number
): HealthCheckResult {
  const duration =
    analysis.durationSeconds && analysis.durationSeconds > 0
      ? analysis.durationSeconds
      : fallbackDurationSeconds;
  const ratio =
    duration > 0
      ? Math.max(0, Math.min(1, analysis.freezeSeconds / duration)): 0;
  if (ratio >= RECORDING_HEALTH_THRESHOLDS.videoReviewRatio) {
    return {
      id: "video_frozen",
      outcome: "warn",
      reason: `video is ${Math.round(ratio * 100)}% static/frozen; screen-share/camera-off is valid, review only (not a failure)`,
    };
  }
  return {
    id: "video_frozen",
    outcome: "pass",
    reason: `static/frozen frames ${Math.round(ratio * 100)}%`,
  };
}

function pushDependencyWarnings(
  checks: HealthCheckResult[],
  reason: string,
  ids: string[]
): void {
  for (const id of ids) {
    checks.push({ id, outcome: "warn", reason });
  }
}

export async function runRecordingHealthCheck(
  metadata: RecordingHealthMetadata,
  deps: RecordingHealthDeps
): Promise<RecordingHealthResult> {
  const checks: HealthCheckResult[] = [];

  // 1. Metadata / retention / Daily cleanup consistency.
  const key = metadata.recordingUrl;
  if (!key) {
    checks.push({
      id: "recording_key",
      outcome: "fail",
      reason: "recordingUrl is missing on the session row",
    });
  } else if (!key.startsWith("recordings/")) {
    checks.push({
      id: "recording_key",
      outcome: "fail",
      reason: "recordingUrl is outside the recordings/ namespace",
    });
  } else {
    checks.push({
      id: "recording_key",
      outcome: "pass",
      reason: "recordingUrl uses the recordings/ prefix",
    });
  }

  if (metadata.recordingTransferStatus !== "ready") {
    checks.push({
      id: "retention_expiry",
      outcome: "fail",
      reason: `recordingTransferStatus is ${metadata.recordingTransferStatus ?? "undefined"}; expected ready`,
    });
  } else if (
    metadata.recordingExpiresAt === undefined ||
    !Number.isFinite(metadata.recordingExpiresAt)
  ) {
    checks.push({
      id: "retention_expiry",
      outcome: "fail",
      reason: "ready recording has no finite recordingExpiresAt",
    });
  } else if (metadata.recordingExpiresAt > metadata.now) {
    checks.push({
      id: "retention_expiry",
      outcome: "pass",
      reason: "recordingExpiresAt is in the future",
    });
  } else {
    const overdueMs = metadata.now - metadata.recordingExpiresAt;
    if (overdueMs > RECORDING_HEALTH_THRESHOLDS.retentionOverdueFailMs) {
      checks.push({
        id: "retention_expiry",
        outcome: "fail",
        reason: `ready recording is ${formatSeconds(overdueMs / 1000)} past expiry (>24h cleanup window)`,
      });
    } else {
      checks.push({
        id: "retention_expiry",
        outcome: "warn",
        reason: `recording is ${formatSeconds(overdueMs / 1000)} past expiry but within 24h cleanup grace`,
      });
    }
  }

  if (metadata.recordingDailyCleanupStatus === "done") {
    checks.push({
      id: "daily_cleanup_status",
      outcome: "pass",
      reason: "Daily source cleanup is done",
    });
  } else if (metadata.recordingDailyCleanupStatus === "failed") {
    checks.push({
      id: "daily_cleanup_status",
      outcome: "fail",
      reason: "Daily source cleanup is failed",
    });
  } else if (metadata.recordingDailyCleanupStatus === "pending") {
    if (
      metadata.recordingDailyCleanupUpdatedAt !== undefined &&
      Number.isFinite(metadata.recordingDailyCleanupUpdatedAt) &&
      metadata.now - metadata.recordingDailyCleanupUpdatedAt >
        RECORDING_HEALTH_THRESHOLDS.dailyCleanupPendingStuckMs
    ) {
      checks.push({
        id: "daily_cleanup_status",
        outcome: "fail",
        reason: `Daily source cleanup has been pending for >${formatSeconds(RECORDING_HEALTH_THRESHOLDS.dailyCleanupPendingStuckMs / 1000)}`,
      });
    } else if (metadata.recordingDailyCleanupUpdatedAt === undefined) {
      checks.push({
        id: "daily_cleanup_status",
        outcome: "warn",
        reason: "Daily source cleanup is pending without an updated timestamp",
      });
    } else {
      checks.push({
        id: "daily_cleanup_status",
        outcome: "pass",
        reason: "Daily source cleanup is pending within the 10-minute window",
      });
    }
  } else if (metadata.recordingDailyCleanupStatus === undefined) {
    checks.push({
      id: "daily_cleanup_status",
      outcome: "warn",
      reason: "legacy row without recordingDailyCleanupStatus",
    });
  } else {
    checks.push({
      id: "daily_cleanup_status",
      outcome: "warn",
      reason: `unknown recordingDailyCleanupStatus: ${metadata.recordingDailyCleanupStatus}`,
    });
  }

  // 2. B2 object HEAD checks.
  let head: B2HeadResult | null = null;
  let headError: string | undefined;
  let objectReady = false;
  if (!key || !key.startsWith("recordings/")) {
    checks.push({
      id: "b2_object_exists",
      outcome: "fail",
      reason: "not checked: recording key is missing or outside recordings/",
    });
    checks.push({
      id: "b2_object_non_empty",
      outcome: "fail",
      reason: "not checked: recording key is missing or outside recordings/",
    });
    checks.push({
      id: "b2_content_type",
      outcome: "fail",
      reason: "not checked: recording key is missing or outside recordings/",
    });
  } else {
    try {
      head = await deps.getObjectHead(key);
      if (!head || !head.exists) {
        checks.push({
          id: "b2_object_exists",
          outcome: "fail",
          reason: "B2 object does not exist",
        });
      } else {
        checks.push({
          id: "b2_object_exists",
          outcome: "pass",
          reason: "B2 object exists",
        });
      }
    } catch (error) {
      headError = errorMessage(error);
      checks.push({
        id: "b2_object_exists",
        outcome: "fail",
        reason: `B2 HEAD failed: ${headError}`,
      });
    }

    if (!head || !head.exists) {
      checks.push({
        id: "b2_object_non_empty",
        outcome: "fail",
        reason: "not verified: B2 object is missing",
      });
      checks.push({
        id: "b2_content_type",
        outcome: "fail",
        reason: "not verified: B2 object is missing",
      });
    } else {
      if (typeof head.size === "number" && head.size > 0) {
        checks.push({
          id: "b2_object_non_empty",
          outcome: "pass",
          reason: `B2 object has ${head.size} bytes`,
        });
        objectReady = true;
      } else {
        checks.push({
          id: "b2_object_non_empty",
          outcome: "fail",
          reason: `B2 object is empty or size unavailable (${head.size ?? "undefined"})`,
        });
      }

      const contentType = head.contentType?.trim().toLowerCase();
      if (!contentType) {
        checks.push({
          id: "b2_content_type",
          outcome: "fail",
          reason: "B2 content type is missing",
        });
      } else if (contentType === "video/mp4") {
        checks.push({
          id: "b2_content_type",
          outcome: "pass",
          reason: "B2 content type is video/mp4",
        });
      } else if (contentType.startsWith("video/")) {
        checks.push({
          id: "b2_content_type",
          outcome: "warn",
          reason: `B2 content type is ${contentType} (video/* but not video/mp4)`,
        });
      } else {
        checks.push({
          id: "b2_content_type",
          outcome: "fail",
          reason: `B2 content type is ${contentType} (expected video/mp4)`,
        });
      }
    }
  }

  // 3. Signed playback URL + Range behavior.
  let signedUrl: string | undefined;
  let rangeOk = false;
  const skipPlaybackAndMediaDeps = [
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
  ];

  if (!objectReady || !key) {
    checks.push({
      id: "playback_signed_url",
      outcome: "warn",
      reason: "not checked: B2 object is unavailable or empty",
    });
    pushDependencyWarnings(
      checks,
      "not checked: B2 object is unavailable or empty",
      skipPlaybackAndMediaDeps
    );
    checks.push({
      id: "temp_cleanup",
      outcome: "pass",
      reason: "no temporary copy created",
    });
  } else {
    const contentTypeForPlayback = head?.contentType?.trim() || "video/mp4";
    try {
      const url = await deps.getSignedPlaybackUrl(key, contentTypeForPlayback);
      if (typeof url !== "string" || !/^https:\/\//i.test(url)) {
        checks.push({
          id: "playback_signed_url",
          outcome: "fail",
          reason: "signed playback URL is missing or not https",
        });
      } else {
        signedUrl = url;
        checks.push({
          id: "playback_signed_url",
          outcome: "pass",
          reason: "https signed playback URL issued",
        });
      }
    } catch (error) {
      checks.push({
        id: "playback_signed_url",
        outcome: "fail",
        reason: `signed playback URL failed: ${errorMessage(error)}`,
      });
    }

    const objectSize = head?.size ?? 0;
    const rangeEnd = Math.min(
      RECORDING_HEALTH_THRESHOLDS.rangeProbeBytes - 1,
      Math.max(0, objectSize - 1)
    );
    const expectedRangeLength = rangeEnd + 1;
    const rangeHeader = `bytes=0-${rangeEnd}`;

    if (!signedUrl) {
      checks.push({
        id: "playback_range",
        outcome: "warn",
        reason: "not checked: signed playback URL unavailable",
      });
    } else {
      try {
        const range = await deps.fetchRange(signedUrl, rangeHeader);
        const problems: string[] = [];
        if (range.status !== 206) {
          problems.push(`expected HTTP 206, got ${range.status}`);
        }
        const contentRange = headerValue(range.headers, "content-range");
        const contentRangeMatch = contentRange?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
        if (!contentRange || !contentRangeMatch) {
          problems.push(
            `missing/invalid content-range header (${contentRange ?? "undefined"})`
          );
        } else if (
          Number(contentRangeMatch[1]) !== 0 ||
          Number(contentRangeMatch[2]) !== rangeEnd ||
          Number(contentRangeMatch[3]) !== objectSize
        ) {
          problems.push(
            `content-range ${contentRange} does not match bytes 0-${rangeEnd}/${objectSize}`
          );
        }
        const rangeContentType = headerValue(range.headers, "content-type")
          ?.trim()
          .toLowerCase();
        if (!rangeContentType || !rangeContentType.startsWith("video/")) {
          problems.push(
            `unexpected range content-type (${rangeContentType ?? "undefined"})`
          );
        }
        if (range.bytesRead !== expectedRangeLength) {
          problems.push(
            `expected ${expectedRangeLength} range bytes, read ${range.bytesRead}`
          );
        }
        if (problems.length > 0) {
          checks.push({
            id: "playback_range",
            outcome: "fail",
            reason: problems.join("; "),
          });
        } else {
          rangeOk = true;
          checks.push({
            id: "playback_range",
            outcome: "pass",
            reason: `HTTP 206 content-range bytes 0-${rangeEnd}/${objectSize}, ${range.bytesRead} bytes read`,
          });
        }
      } catch (error) {
        checks.push({
          id: "playback_range",
          outcome: "fail",
          reason: `range request failed: ${errorMessage(error)}`,
        });
      }
    }

    // 4. Temporary copy + probe/media checks, always cleaned up in finally.
    let tempDir: string | undefined;
    try {
      try {
        tempDir = await deps.createTempDir();
      } catch (error) {
        checks.push({
          id: "temp_copy_download",
          outcome: "fail",
          reason: `createTempDir failed: ${errorMessage(error)}`,
        });
      }

      let filePath: string | undefined;
      if (!tempDir) {
        // No media checks possible.
      } else if (!signedUrl) {
        checks.push({
          id: "temp_copy_download",
          outcome: "warn",
          reason: "not checked: signed playback URL unavailable",
        });
      } else if (!rangeOk) {
        checks.push({
          id: "temp_copy_download",
          outcome: "warn",
          reason: "not checked: playback range check failed",
        });
      } else {
        try {
          const downloaded = await deps.downloadToTempFile({
            url: signedUrl,
            destDir: tempDir,
            expectedSize: head?.size,
          });
          filePath = downloaded.filePath;
          checks.push({
            id: "temp_copy_download",
            outcome: "pass",
            reason: "temporary copy downloaded",
          });
        } catch (error) {
          checks.push({
            id: "temp_copy_download",
            outcome: "fail",
            reason: `temporary copy download failed: ${errorMessage(error)}`,
          });
        }
      }

      if (!tempDir) {
        pushDependencyWarnings(
          checks,
          "not checked: temp directory unavailable",
          [
            "ffprobe_container",
            "video_stream",
            "audio_stream",
            "duration_consistency",
            "decode_samples",
            "audio_silence",
            "audio_clipping",
            "video_black",
            "video_frozen",
          ]
        );
      } else if (!filePath) {
        const reason = checks.find((c): boolean => c.id === "temp_copy_download")?.reason;
        pushDependencyWarnings(
          checks,
          `not checked: temporary copy unavailable (${reason ?? "unknown"})`,
          [
            "ffprobe_container",
            "video_stream",
            "audio_stream",
            "duration_consistency",
            "decode_samples",
            "audio_silence",
            "audio_clipping",
            "video_black",
            "video_frozen",
          ]
        );
      } else {
        let probe: FfprobeResult | undefined;
        let probeError: string | undefined;
        try {
          probe = await deps.probe(filePath);
        } catch (error) {
          probeError = errorMessage(error);
        }

        if (probeError || !probe) {
          checks.push({
            id: "ffprobe_container",
            outcome: "fail",
            reason: `FFprobe failed: ${probeError ?? "no result"}`,
          });
          pushDependencyWarnings(
            checks,
            "not checked: FFprobe failed",
            [
              "video_stream",
              "audio_stream",
              "duration_consistency",
              "decode_samples",
              "audio_silence",
              "audio_clipping",
              "video_black",
              "video_frozen",
            ]
          );
        } else {
          const duration = probe.durationSeconds ?? 0;
          const containerProblems: string[] = [];
          if (!probe.formatName) containerProblems.push("missing container format");
          if (!Number.isFinite(duration) || duration <= 0) {
            containerProblems.push(`invalid duration (${probe.durationSeconds ?? "undefined"})`);
          }
          if (!Array.isArray(probe.streams) || probe.streams.length === 0) {
            containerProblems.push("no streams");
          }
          checks.push(
            containerProblems.length > 0
              ? {
                  id: "ffprobe_container",
                  outcome: "fail",
                  reason: containerProblems.join("; "),
                }
              : {
                  id: "ffprobe_container",
                  outcome: "pass",
                  reason: `container=${probe.formatName}, duration=${formatSeconds(duration)}, streams=${probe.streams.length}`,
                }
          );

          const videoCheck = evaluateVideoStream(probe);
          const audioCheck = evaluateAudioStream(probe);
          checks.push(videoCheck, audioCheck);
          checks.push(evaluateDurationConsistency(metadata, probe));

          // Beginning/middle/end decode samples.
          const samplePoints = planDecodeSamplePoints(duration);
          if (samplePoints.length === 0) {
            checks.push({
              id: "decode_samples",
              outcome: "fail",
              reason: "no valid duration for decode samples",
            });
          } else {
            const sampleResults: DecodeSampleResult[] = [];
            for (const point of samplePoints) {
              try {
                const decoded = await deps.decodeSample(filePath, point);
                sampleResults.push({
                  ...point,
                  ok: decoded.ok,
                  error: decoded.error,
                });
              } catch (error) {
                sampleResults.push({
                  ...point,
                  ok: false,
                  error: errorMessage(error),
                });
              }
            }
            const failedSamples = sampleResults.filter((sample): boolean => !sample.ok);
            if (failedSamples.length > 0) {
              checks.push({
                id: "decode_samples",
                outcome: "fail",
                reason: `decode failed at ${failedSamples
                  .map(
                    (sample): string =>
                      `${sample.label}@${formatSeconds(sample.startSeconds)}${sample.error ? ` (${sample.error})` : ""}`
                  )
                  .join("; ")}`,
              });
            } else {
              checks.push({
                id: "decode_samples",
                outcome: "pass",
                reason: `decoded ${sampleResults.length} sample(s): ${sampleResults
                  .map(
                    (sample): string =>
                      `${sample.label}@${formatSeconds(sample.startSeconds)}`
                  )
                  .join(", ")}`,
              });
            }
          }

          const hasAudio = Boolean(probe.streams.find((s): boolean => s.type === "audio"));
          if (!hasAudio) {
            checks.push({
              id: "audio_silence",
              outcome: "fail",
              reason: "no audio stream to analyze",
            });
            checks.push({
              id: "audio_clipping",
              outcome: "fail",
              reason: "no audio stream to analyze",
            });
          } else if (!Number.isFinite(duration) || duration <= 0) {
            checks.push({
              id: "audio_silence",
              outcome: "warn",
              reason: "not checked: probed duration invalid",
            });
            checks.push({
              id: "audio_clipping",
              outcome: "warn",
              reason: "not checked: probed duration invalid",
            });
          } else {
            try {
              const audioAnalysis = await deps.analyzeAudio(filePath, duration);
              checks.push(evaluateAudioSilence(audioAnalysis, duration));
              checks.push(evaluateAudioClipping(audioAnalysis));
            } catch (error) {
              checks.push({
                id: "audio_silence",
                outcome: "fail",
                reason: `audio analysis failed: ${errorMessage(error)}`,
              });
              checks.push({
                id: "audio_clipping",
                outcome: "fail",
                reason: `audio analysis failed: ${errorMessage(error)}`,
              });
            }
          }

          const hasVideo = Boolean(probe.streams.find((s): boolean => s.type === "video"));
          if (!hasVideo) {
            checks.push({
              id: "video_black",
              outcome: "warn",
              reason: "no video stream (audio-only recording possible; not failed)",
            });
            checks.push({
              id: "video_frozen",
              outcome: "warn",
              reason: "no video stream (audio-only recording possible; not failed)",
            });
          } else if (!Number.isFinite(duration) || duration <= 0) {
            checks.push({
              id: "video_black",
              outcome: "warn",
              reason: "not checked: probed duration invalid",
            });
            checks.push({
              id: "video_frozen",
              outcome: "warn",
              reason: "not checked: probed duration invalid",
            });
          } else {
            try {
              const videoAnalysis = await deps.analyzeVideo(filePath, duration);
              checks.push(evaluateVideoBlack(videoAnalysis, duration));
              checks.push(evaluateVideoFrozen(videoAnalysis, duration));
            } catch (error) {
              checks.push({
                id: "video_black",
                outcome: "fail",
                reason: `video analysis failed: ${errorMessage(error)}`,
              });
              checks.push({
                id: "video_frozen",
                outcome: "fail",
                reason: `video analysis failed: ${errorMessage(error)}`,
              });
            }
          }
        }
      }
    } finally {
      if (tempDir) {
        try {
          await deps.removeTempDir(tempDir);
          checks.push({
            id: "temp_cleanup",
            outcome: "pass",
            reason: "temporary copy removed",
          });
        } catch (error) {
          checks.push({
            id: "temp_cleanup",
            outcome: "fail",
            reason: `temporary copy cleanup failed: ${errorMessage(error)}`,
          });
        }
      } else {
        checks.push({
          id: "temp_cleanup",
          outcome: "pass",
          reason: "no temporary copy created",
        });
      }
    }
  }

  const failures = checks.filter((check): boolean => check.outcome === "fail");
  const warnings = checks.filter((check): boolean => check.outcome === "warn");
  const status: RecordingHealthStatus =
    failures.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";

  const result: RecordingHealthResult = {
    sessionId: metadata.sessionId,
    status,
    checkedAt: metadata.now,
    checks,
    failures,
    warnings,
    alert: {
      attempted: false,
      status: "not_needed",
    },
  };

  if (status === "fail") {
    if (!deps.sendFailureAlert) {
      result.alert.status = "skipped";
    } else {
      result.alert.attempted = true;
      try {
        result.alert.status = await deps.sendFailureAlert({
          sessionId: metadata.sessionId,
          failedChecks: failures.map(
            (check): HealthCheckResult => ({ ...check })
          ),
          warningCount: warnings.length,
          checkedAt: metadata.now,
        });
      } catch (error) {
        result.alert.status = "failed";
        result.alert.error = errorMessage(error);
      }
    }
  }

  if (deps.log) {
    try {
      if (status === "fail") {
        deps.log.error("Recording health check failed", {
          sessionId: metadata.sessionId,
          status,
          failures: failures.map(
            (check): { id: string; reason: string } => ({
              id: check.id,
              reason: check.reason,
            })
          ),
          warningCount: warnings.length,
          alertStatus: result.alert.status,
        });
      } else if (status === "warn") {
        const context: Record<string, unknown> = {
          sessionId: metadata.sessionId,
          status,
          warnings: warnings.map(
            (check): { id: string; reason: string } => ({
              id: check.id,
              reason: check.reason,
            })
          ),
        };
        // Call as a bound method so logger implementations that rely on
        // `this` (e.g. Trigger's SDK logger/_LoggerAPI) keep their receiver.
        if (typeof deps.log.warn === "function") {
          deps.log.warn("Recording health check has warnings", context);
        } else {
          deps.log.info("Recording health check has warnings", context);
        }
      } else {
        deps.log.info("Recording health check passed", {
          sessionId: metadata.sessionId,
          status,
          checkCount: checks.length,
        });
      }
    } catch {
      // Diagnostics are best-effort; a logger failure must not discard or
      // turn a completed health result into a failed task run.
    }
  }

  return result;
}

/** Explicit predicate for the failure-only alert policy. */
export function shouldSendHealthAlert(result: RecordingHealthResult): boolean {
  return result.status === "fail" && result.failures.length > 0;
}

export function buildRecordingHealthAlertMessage(
  alert: RecordingHealthFailureAlert
): { subject: string; text: string } {
  const subject = `[recordings health] ${alert.sessionId}: ${alert.failedChecks.length} failed check(s)`;
  const lines = [
    `Recording health check failed for session ${alert.sessionId} at ${new Date(alert.checkedAt).toISOString()}.`,
    `Failed checks: ${alert.failedChecks.length}. Warning checks (not alerted): ${alert.warningCount}.`,
    "",
    ...alert.failedChecks.map(
      (check): string => `- ${check.id}: ${check.reason}`
    ),
  ];
  return { subject, text: lines.join("\n") };
}
