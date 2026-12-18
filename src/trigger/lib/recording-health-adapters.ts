/**
 * Node/FFmpeg/B2 adapters for the recording health check.
 *
 * The pure runner lives in `recording-health.ts`; this file supplies the
 * real filesystem/process/B2/playback implementations. Tests can use the
 * parsers and factories with fake binaries/fetch without touching B2.
 */

import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  getRecordingStreamUrl,
  headRecordingFile,
} from "@mentorships/storage";
import {
  buildRecordingHealthAlertMessage,
  type AudioAnalysis,
  type B2HeadResult,
  type DecodeSamplePoint,
  type FfprobeResult,
  type FfprobeStream,
  type HealthAlertResult,
  type HealthLogger,
  type RangeProbeResult,
  type RecordingHealthDeps,
  type RecordingHealthFailureAlert,
  type VideoAnalysis,
} from "./recording-health";

const execFileAsync = promisify(execFile);
const BINARY_MAX_BUFFER = 10 * 1024 * 1024;
const BINARY_TIMEOUT_MS = 60_000;

async function runBinary(
  file: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(file, args, {
      encoding: "utf8",
      maxBuffer: BINARY_MAX_BUFFER,
      timeout: BINARY_TIMEOUT_MS,
    });
    return {
      stdout: typeof result.stdout === "string" ? result.stdout : String(result.stdout),
      stderr: typeof result.stderr === "string" ? result.stderr : String(result.stderr),
    };
  } catch (error) {
    const err = error as {
      message?: string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const stderr =
      typeof err.stderr === "string"
        ? err.stderr
        : err.stderr
          ? String(err.stderr)
          : "";
    const detail = stderr.trim() || err.message || "unknown error";
    throw new Error(`${file} failed: ${detail.slice(0, 500)}`);
  }
}

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseFrameRate(value: unknown): number | undefined {
  if (typeof value === "number") return value > 0 ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (value.includes("/")) {
    const [numRaw, denRaw] = value.split("/");
    const num = Number(numRaw);
    const den = Number(denRaw);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
      return undefined;
    }
    return num / den;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseFfprobeJson(stdout: string): FfprobeResult {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("FFprobe returned invalid JSON");
  }
  if (!raw || typeof raw !== "object") {
    throw new Error("FFprobe returned a non-object payload");
  }
  const payload = raw as {
    format?: Record<string, unknown>;
    streams?: Array<Record<string, unknown>>;
  };
  const format = payload.format ?? {};
  const formatName =
    typeof format.format_name === "string" && format.format_name.trim() !== ""
      ? format.format_name
      : undefined;

  const rawStreams = Array.isArray(payload.streams) ? payload.streams : [];
  const streams: FfprobeStream[] = rawStreams.map((stream) => ({
    type: typeof stream.codec_type === "string" ? stream.codec_type : undefined,
    codec: typeof stream.codec_name === "string" ? stream.codec_name : undefined,
    width: toFiniteNumber(stream.width),
    height: toFiniteNumber(stream.height),
    frameRate:
      parseFrameRate(stream.avg_frame_rate) ??
      parseFrameRate(stream.r_frame_rate),
    channels: toFiniteNumber(stream.channels),
    sampleRate: toFiniteNumber(stream.sample_rate),
  }));

  let durationSeconds = toFiniteNumber(format.duration);
  if (durationSeconds === undefined) {
    const streamDurations = rawStreams
      .map((stream) => toFiniteNumber(stream.duration))
      .filter((value): value is number => value !== undefined && value > 0);
    if (streamDurations.length > 0) {
      durationSeconds = Math.max(...streamDurations);
    }
  }

  return {
    formatName,
    durationSeconds,
    streams,
  };
}

export function parseAudioAnalysisOutput(
  output: string,
  durationSeconds?: number
): AudioAnalysis {
  let silenceSeconds = 0;
  let openSilenceStart: number | null = null;
  let maxVolumeDb: number | null = null;
  let meanVolumeDb: number | null = null;
  let peakLevelDbMax: number | null = null;
  let peakCountSum = 0;
  let totalSampleCount = 0;

  for (const line of output.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*(-?[\d.]+)/);
    const endMatch = line.match(/silence_end:\s*(-?[\d.]+)/);
    const durationMatch = line.match(/silence_duration:\s*([\d.]+)/);
    if (startMatch && endMatch) {
      const start = Number(startMatch[1]);
      const end = Number(endMatch[1]);
      const duration = durationMatch ? Number(durationMatch[1]) : end - start;
      if (Number.isFinite(duration) && duration > 0) silenceSeconds += duration;
      openSilenceStart = null;
    } else if (startMatch) {
      openSilenceStart = Number(startMatch[1]);
    } else if (endMatch) {
      const end = Number(endMatch[1]);
      const duration = durationMatch
        ? Number(durationMatch[1])
        : openSilenceStart !== null
          ? end - openSilenceStart
          : 0;
      if (Number.isFinite(duration) && duration > 0) silenceSeconds += duration;
      openSilenceStart = null;
    }

    const meanMatch = line.match(/mean_volume:\s*(-?[\d.]+)\s*dB/);
    if (meanMatch) meanVolumeDb = Number(meanMatch[1]);
    const maxMatch = line.match(/max_volume:\s*(-?[\d.]+)\s*dB/);
    if (maxMatch) maxVolumeDb = Number(maxMatch[1]);

    const peakDbMatch = line.match(/Peak level dB:\s*(-?[\d.]+)/);
    if (peakDbMatch) {
      const value = Number(peakDbMatch[1]);
      peakLevelDbMax =
        peakLevelDbMax === null ? value : Math.max(peakLevelDbMax, value);
    }
    const peakCountMatch = line.match(/Peak count:\s*(\d+)/);
    if (peakCountMatch) peakCountSum += Number(peakCountMatch[1]);
    const samplesMatch = line.match(/Number of samples:\s*(\d+)/);
    if (samplesMatch) totalSampleCount += Number(samplesMatch[1]);
  }

  if (
    openSilenceStart !== null &&
    durationSeconds !== undefined &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > openSilenceStart
  ) {
    silenceSeconds += durationSeconds - openSilenceStart;
  }

  const clippedSampleCount =
    peakLevelDbMax !== null && peakLevelDbMax >= -0.1 ? peakCountSum : 0;
  const finalMaxVolumeDb = maxVolumeDb ?? peakLevelDbMax;

  return {
    durationSeconds,
    silenceSeconds: Math.max(0, silenceSeconds),
    maxVolumeDb: finalMaxVolumeDb,
    meanVolumeDb,
    clippedSampleCount,
    totalSampleCount,
  };
}

export function parseVideoAnalysisOutput(
  output: string,
  durationSeconds?: number
): VideoAnalysis {
  let blackSeconds = 0;
  let openBlackStart: number | null = null;
  let freezeSeconds = 0;
  let openFreezeStart: number | null = null;
  let pendingFreezeDuration: number | null = null;

  for (const line of output.split(/\r?\n/)) {
    const blackStart = line.match(/black_start:\s*([\d.]+)/);
    const blackEnd = line.match(/black_end:\s*([\d.]+)/);
    const blackDuration = line.match(/black_duration:\s*([\d.]+)/);
    if (blackStart && blackEnd) {
      const start = Number(blackStart[1]);
      const end = Number(blackEnd[1]);
      const duration = blackDuration ? Number(blackDuration[1]) : end - start;
      if (Number.isFinite(duration) && duration > 0) blackSeconds += duration;
      openBlackStart = null;
    } else if (blackStart) {
      openBlackStart = Number(blackStart[1]);
    } else if (blackEnd) {
      const end = Number(blackEnd[1]);
      const duration = blackDuration
        ? Number(blackDuration[1])
        : openBlackStart !== null
          ? end - openBlackStart
          : 0;
      if (Number.isFinite(duration) && duration > 0) blackSeconds += duration;
      openBlackStart = null;
    }

    const freezeStart = line.match(/freeze_start:\s*([\d.]+)/);
    const freezeEnd = line.match(/freeze_end:\s*([\d.]+)/);
    const freezeDuration = line.match(/freeze_duration:\s*([\d.]+)/);
    if (freezeStart && freezeEnd) {
      const start = Number(freezeStart[1]);
      const end = Number(freezeEnd[1]);
      const duration = freezeDuration ? Number(freezeDuration[1]) : end - start;
      if (Number.isFinite(duration) && duration > 0) freezeSeconds += duration;
      openFreezeStart = null;
      pendingFreezeDuration = null;
    } else if (freezeStart) {
      openFreezeStart = Number(freezeStart[1]);
      pendingFreezeDuration = null;
    } else if (freezeDuration) {
      if (openFreezeStart !== null) {
        pendingFreezeDuration = Number(freezeDuration[1]);
      }
    } else if (freezeEnd) {
      const end = Number(freezeEnd[1]);
      const duration =
        pendingFreezeDuration !== null
          ? pendingFreezeDuration
          : openFreezeStart !== null
            ? end - openFreezeStart
            : 0;
      if (Number.isFinite(duration) && duration > 0) freezeSeconds += duration;
      openFreezeStart = null;
      pendingFreezeDuration = null;
    }
  }

  if (
    openBlackStart !== null &&
    durationSeconds !== undefined &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > openBlackStart
  ) {
    blackSeconds += durationSeconds - openBlackStart;
  }
  if (
    openFreezeStart !== null &&
    durationSeconds !== undefined &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > openFreezeStart
  ) {
    const duration =
      pendingFreezeDuration ?? durationSeconds - openFreezeStart;
    if (Number.isFinite(duration) && duration > 0) freezeSeconds += duration;
  }

  return {
    durationSeconds,
    blackSeconds: Math.max(0, blackSeconds),
    freezeSeconds: Math.max(0, freezeSeconds),
  };
}

export type MediaAdapterOptions = {
  ffprobePath?: string;
  ffmpegPath?: string;
};

export function createTempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "recording-health-"));
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

export async function downloadUrlToTempFile(params: {
  url: string;
  destDir: string;
  expectedSize?: number;
}): Promise<{ filePath: string }> {
  const filePath = path.join(params.destDir, "recording.mp4");
  try {
    const response = await fetch(params.url, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`download failed: HTTP ${response.status}`);
    }
    const body = response.body;
    if (!body) {
      throw new Error("download failed: response body missing");
    }
    const source = Readable.from(
      (async function* () {
        const reader = body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) yield Buffer.from(value);
          }
        } finally {
          try {
            await reader.cancel();
          } catch {
            // Best-effort cancel; the stream is already done/aborted.
          }
        }
      })()
    );
    await pipeline(source, createWriteStream(filePath));
    if (params.expectedSize !== undefined) {
      const info = await stat(filePath);
      if (info.size !== params.expectedSize) {
        throw new Error(
          `downloaded ${info.size} bytes, expected ${params.expectedSize}`
        );
      }
    }
    return { filePath };
  } catch (error) {
    await rm(filePath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function createFfprobeAdapter(binary: string): (
  filePath: string
) => Promise<FfprobeResult> {
  return async (filePath: string) => {
    const { stdout } = await runBinary(binary, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    return parseFfprobeJson(stdout);
  };
}

export function createDecodeSampleAdapter(binary: string): (
  filePath: string,
  point: DecodeSamplePoint
) => Promise<{ ok: boolean; error?: string }> {
  return async (filePath: string, point: DecodeSamplePoint) => {
    try {
      await runBinary(binary, [
        "-hide_banner",
        "-nostats",
        "-v",
        "error",
        "-ss",
        String(point.startSeconds),
        "-i",
        filePath,
        "-t",
        String(point.durationSeconds),
        "-map",
        "0:v?",
        "-map",
        "0:a?",
        "-f",
        "null",
        "-",
      ]);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}

export function createAudioAnalysisAdapter(binary: string): (
  filePath: string,
  durationSeconds: number
) => Promise<AudioAnalysis> {
  return async (filePath: string, durationSeconds: number) => {
    const { stdout, stderr } = await runBinary(binary, [
      "-hide_banner",
      "-nostats",
      "-v",
      "info",
      "-i",
      filePath,
      "-vn",
      "-af",
      "silencedetect=noise=-50dB:d=2,volumedetect,astats=metadata=0:reset=0",
      "-f",
      "null",
      "-",
    ]);
    return parseAudioAnalysisOutput(`${stdout}\n${stderr}`, durationSeconds);
  };
}

export function createVideoAnalysisAdapter(binary: string): (
  filePath: string,
  durationSeconds: number
) => Promise<VideoAnalysis> {
  return async (filePath: string, durationSeconds: number) => {
    const { stdout, stderr } = await runBinary(binary, [
      "-hide_banner",
      "-nostats",
      "-v",
      "info",
      "-i",
      filePath,
      "-an",
      "-vf",
      "blackdetect=d=2:pix_th=0.10,freezedetect=n=-60dB:d=2",
      "-f",
      "null",
      "-",
    ]);
    return parseVideoAnalysisOutput(`${stdout}\n${stderr}`, durationSeconds);
  };
}

export async function fetchB2Range(
  url: string,
  rangeHeader: string
): Promise<RangeProbeResult> {
  const response = await fetch(url, {
    headers: { Range: rangeHeader },
    signal: AbortSignal.timeout(15_000),
  });
  const headers: Record<string, string | undefined> = {};
  response.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });

  const match = rangeHeader.match(/^bytes=0-(\d+)$/);
  const expectedBytes = match ? Number(match[1]) + 1 : 1024;
  let bytesRead = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      while (bytesRead < expectedBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) bytesRead += value.byteLength;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Best-effort cancel; the body is already consumed/aborted.
      }
    }
  }
  return { status: response.status, headers, bytesRead };
}

export function createRecordingHealthRuntimeDeps(options: {
  ffprobePath?: string;
  ffmpegPath?: string;
  tempDir?: () => Promise<string>;
  removeTempDir?: (dir: string) => Promise<void>;
  sendFailureAlert?: (
    alert: RecordingHealthFailureAlert
  ) => Promise<HealthAlertResult>;
  log?: HealthLogger;
} = {}): RecordingHealthDeps {
  const ffprobePath =
    options.ffprobePath ?? process.env.FFPROBE_PATH?.trim() ?? "ffprobe";
  const ffmpegPath =
    options.ffmpegPath ?? process.env.FFMPEG_PATH?.trim() ?? "ffmpeg";
  return {
    getObjectHead: async (key: string): Promise<B2HeadResult | null> => {
      const metadata = await headRecordingFile(key);
      if (!metadata) return null;
      return {
        exists: true,
        size: metadata.size,
        contentType: metadata.contentType,
      };
    },
    getSignedPlaybackUrl: (key: string, contentType: string) =>
      getRecordingStreamUrl(key, contentType, 300),
    fetchRange: fetchB2Range,
    createTempDir: options.tempDir ?? createTempDir,
    removeTempDir: options.removeTempDir ?? removeTempDir,
    downloadToTempFile: downloadUrlToTempFile,
    probe: createFfprobeAdapter(ffprobePath),
    decodeSample: createDecodeSampleAdapter(ffmpegPath),
    analyzeAudio: createAudioAnalysisAdapter(ffmpegPath),
    analyzeVideo: createVideoAnalysisAdapter(ffmpegPath),
    sendFailureAlert: options.sendFailureAlert,
    log: options.log,
  };
}

/**
 * Failure-only email sender for future approved staging wiring. It is a
 * no-op ("skipped") unless BOTH explicit opt-in flags/recipient are present:
 * `RECORDING_HEALTH_ALERTS_ENABLED=true` and
 * `RECORDING_HEALTH_ALERT_EMAIL=<recipient>`. This PR does not add a schedule
 * or enable it in any environment.
 */
export function createEnvGatedFailureAlertSender(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
} = {}): (alert: RecordingHealthFailureAlert) => Promise<HealthAlertResult> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (alert: RecordingHealthFailureAlert) => {
    if (env.RECORDING_HEALTH_ALERTS_ENABLED !== "true") return "skipped";
    const apiKey = env.RESEND_API_KEY;
    const from =
      env.EMAIL_FROM_TRANSACTIONAL?.trim() || env.EMAIL_FROM?.trim();
    const to = env.RECORDING_HEALTH_ALERT_EMAIL?.trim();
    if (!apiKey || !from || !to) return "skipped";
    const { subject, text } = buildRecordingHealthAlertMessage(alert);
    try {
      const response = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to, subject, text }),
      });
      return response.ok ? "sent" : "failed";
    } catch {
      return "failed";
    }
  };
}
