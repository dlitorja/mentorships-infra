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

export const RECORDING_HEALTH_MEDIA_TIMEOUTS = {
  downloadBaseMs: 30_000,
  downloadMinBytesPerSecond: 128 * 1024,
  downloadMaxMs: 5 * 60_000,
  binaryBaseMs: 60_000,
  binaryPerMediaSecondMs: 1_000,
  audioMaxMs: 5 * 60_000,
  // Long recordings (>50 min) can take ~0.35x media duration to decode through
  // blackdetect/freezedetect on a small worker, so 15m was too low. The
  // worst-case sequential budget is download 5m + probe 1m + 3 decode samples
  // (3m) + audio 5m + video 40m = 54m, inside the task's 60m maxDuration.
  videoMaxMs: 40 * 60_000,
  // Kept as the largest single-command cap for callers that only need an
  // upper bound; phase-specific functions below are used by the adapters.
  maxMs: 40 * 60_000,
} as const;

export function getDownloadTimeoutMs(expectedSize?: number): number {
  const base = RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadBaseMs;
  if (
    expectedSize === undefined ||
    !Number.isFinite(expectedSize) ||
    expectedSize <= 0
  ) {
    return base;
  }
  const scaled = Math.ceil(
    (expectedSize / RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadMinBytesPerSecond) *
      1000
  );
  return Math.min(
    RECORDING_HEALTH_MEDIA_TIMEOUTS.downloadMaxMs,
    Math.max(base, scaled)
  );
}

export function getMediaBinaryTimeoutMs(
  durationSeconds?: number,
  maxMs: number = RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
): number {
  const base = RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryBaseMs;
  if (
    durationSeconds === undefined ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return base;
  }
  const scaled = Math.ceil(
    durationSeconds * RECORDING_HEALTH_MEDIA_TIMEOUTS.binaryPerMediaSecondMs
  );
  const cap =
    Number.isFinite(maxMs) && maxMs > 0
      ? maxMs
      : RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs;
  return Math.min(cap, Math.max(base, scaled));
}

export function getAudioAnalysisTimeoutMs(durationSeconds?: number): number {
  return getMediaBinaryTimeoutMs(
    durationSeconds,
    RECORDING_HEALTH_MEDIA_TIMEOUTS.audioMaxMs
  );
}

export function getVideoAnalysisTimeoutMs(durationSeconds?: number): number {
  return getMediaBinaryTimeoutMs(
    durationSeconds,
    RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
  );
}

export type BinaryAdapterOptions = {
  timeoutMs?: number;
};

function resolveBinaryTimeoutMs(
  override: number | undefined,
  durationSeconds?: number,
  maxMs: number = RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
): number {
  return override !== undefined && Number.isFinite(override) && override > 0
    ? override
    : getMediaBinaryTimeoutMs(durationSeconds, maxMs);
}

function isBinaryTimeoutError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.name === "TimeoutError" || error.code === "ETIMEDOUT") return true;
  // Node's execFile timeout sets `killed: true`. FFmpeg traps SIGTERM and
  // exits with code 255, so `signal` is null even though this was a timeout.
  if (error.killed === true) return true;
  return error.signal === "SIGTERM" || error.signal === "SIGKILL";
}

function isFetchTimeoutError(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutputWithErrorFields(
  value: unknown
): value is { message?: unknown; stdout?: unknown; stderr?: unknown } {
  return typeof value === "object" && value !== null;
}

function outputString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return "";
}

class BinaryRunError extends Error {
  readonly stderr: string;
  readonly stdout: string;

  constructor(message: string, stderr: string, stdout: string) {
    super(message);
    this.name = "BinaryRunError";
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

async function runBinary(
  file: string,
  args: string[],
  timeoutMs: number
): Promise<{ stdout: string; stderr: string }> {
  try {
    const result = await execFileAsync(file, args, {
      encoding: "utf8",
      maxBuffer: BINARY_MAX_BUFFER,
      timeout: timeoutMs,
    });
    return {
      stdout: outputString(result.stdout),
      stderr: outputString(result.stderr),
    };
  } catch (error) {
    if (isBinaryTimeoutError(error)) {
      throw new Error(`${file} timed out after ${timeoutMs}ms`);
    }
    const stderr = isOutputWithErrorFields(error)
      ? outputString(error.stderr)
      : "";
    const stdout = isOutputWithErrorFields(error)
      ? outputString(error.stdout)
      : "";
    const message = isOutputWithErrorFields(error)
      ? outputString(error.message)
      : error instanceof Error
        ? error.message
        : "";
    const errorLine = findFfmpegErrorLine(stderr);
    const detail =
      errorLine ??
      (summarizeStderrTail(stderr) || message || "unknown error");
    throw new BinaryRunError(
      `${file} failed: ${detail.slice(0, 500)}`,
      stderr,
      stdout
    );
  }
}

function findFfmpegErrorLine(stderr: string): string | null {
  // Scans run with `-v level+info` so filter/parser output remains available
  // while error-level lines carry an explicit `[error]`/`[fatal]`/`[panic]`
  // marker (after any component prefix). Do not match error-like words in
  // info-level container metadata/titles.
  const errorLevelPattern = /(?:^|\]\s+)\[(?:error|fatal|panic)\](?:\s|$)/i;
  for (const rawLine of stderr.split(/\r?\n/)) {
    if (errorLevelPattern.test(rawLine)) return rawLine.trim();
  }
  return null;
}

function summarizeStderrTail(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line): string => line.trim())
    .filter((line): boolean => line.length > 0);
  if (lines.length === 0) return "";
  const tail = lines.slice(-3).join(" | ");
  return tail.length > 500 ? tail.slice(-500) : tail;
}

function analysisDecodeError(
  label: "audio" | "video",
  stderr: string
): Error | null {
  const errorLine = findFfmpegErrorLine(stderr);
  if (!errorLine) return null;
  return new Error(
    `FFmpeg ${label} analysis decode error: ${errorLine.slice(0, 500)}`
  );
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
  if (!isRecord(raw)) {
    throw new Error("FFprobe returned a non-object payload");
  }
  const format = isRecord(raw.format) ? raw.format : {};
  const formatName =
    typeof format.format_name === "string" && format.format_name.trim() !== ""
      ? format.format_name
      : undefined;

  const rawStreams = Array.isArray(raw.streams) ? raw.streams : [];
  const recordStreams = rawStreams.filter(
    (stream): stream is Record<string, unknown> => isRecord(stream)
  );
  const streams: FfprobeStream[] = recordStreams.map((stream): FfprobeStream => ({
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
    const streamDurations = recordStreams
      .map((stream): number | undefined => toFiniteNumber(stream.duration))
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
  timeoutMs?: number;
}): Promise<{ filePath: string }> {
  const filePath = path.join(params.destDir, "recording.mp4");
  const timeoutMs =
    params.timeoutMs !== undefined &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? params.timeoutMs
      : getDownloadTimeoutMs(params.expectedSize);
  try {
    const response = await fetch(params.url, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`download failed: HTTP ${response.status}`);
    }
    const body = response.body;
    if (!body) {
      throw new Error("download failed: response body missing");
    }
    const source = Readable.from(
      (async function* (): AsyncGenerator<Buffer, void, unknown> {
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
    await rm(filePath, { force: true }).catch((): undefined => undefined);
    if (isFetchTimeoutError(error)) {
      throw new Error(`download timed out after ${timeoutMs}ms`);
    }
    throw error;
  }
}

export function createFfprobeAdapter(
  binary: string,
  options: BinaryAdapterOptions = {}
): (filePath: string) => Promise<FfprobeResult> {
  return async (filePath: string): Promise<FfprobeResult> => {
    const { stdout } = await runBinary(
      binary,
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        filePath,
      ],
      resolveBinaryTimeoutMs(options.timeoutMs)
    );
    return parseFfprobeJson(stdout);
  };
}

function parseProgressNumber(stdout: string, key: string): number | null {
  let found: number | null = null;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(`${key}=`)) continue;
    const rawValue = line.slice(key.length + 1).trim();
    if (rawValue === "" || rawValue === "N/A") continue;
    const value = Number(rawValue);
    if (Number.isFinite(value)) found = value;
  }
  return found;
}

function parseProgressTimeToMicroseconds(stdout: string): number | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("out_time=")) continue;
    const rawValue = line.slice("out_time=".length).trim();
    const match = rawValue.match(/^(-?)(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    if (!match) continue;
    const sign = match[1] === "-" ? -1 : 1;
    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    const seconds = Number(match[4]);
    if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
      continue;
    }
    return sign * (hours * 3600 + minutes * 60 + seconds) * 1_000_000;
  }
  return null;
}

/**
 * FFmpeg `-progress pipe:1` reports decoded output progress on stdout. Require
 * a positive timestamp, frame, or packet count so an exit-0 run with no
 * decoded frames/audio for the requested window cannot pass.
 */
export function hasDecodedProgressOutput(stdout: string): boolean {
  const outTimeUs = parseProgressNumber(stdout, "out_time_us") ?? 0;
  const outTimeMs = parseProgressNumber(stdout, "out_time_ms") ?? 0;
  const frame = parseProgressNumber(stdout, "frame") ?? 0;
  const packet = parseProgressNumber(stdout, "packet") ?? 0;
  if (outTimeUs > 0 || outTimeMs > 0 || frame > 0 || packet > 0) return true;
  const outTime = parseProgressTimeToMicroseconds(stdout) ?? 0;
  return outTime > 0;
}

export function createDecodeSampleAdapter(
  binary: string,
  options: BinaryAdapterOptions = {}
): (
  filePath: string,
  point: DecodeSamplePoint
) => Promise<{ ok: boolean; error?: string }> {
  return async (
    filePath: string,
    point: DecodeSamplePoint
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const { stdout, stderr } = await runBinary(binary, [
        "-hide_banner",
        "-nostats",
        "-v",
        "error",
        "-progress",
        "pipe:1",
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
      ], resolveBinaryTimeoutMs(options.timeoutMs, point.durationSeconds));
      const errorOutput = stderr.trim();
      if (errorOutput.length > 0) {
        return {
          ok: false,
          error: `FFmpeg decode error: ${errorOutput.slice(0, 500)}`,
        };
      }
      if (!hasDecodedProgressOutput(stdout)) {
        return {
          ok: false,
          error: `FFmpeg produced no decoded output for ${point.label} window`,
        };
      }
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}

export function createAudioAnalysisAdapter(
  binary: string,
  options: BinaryAdapterOptions = {}
): (
  filePath: string,
  durationSeconds: number
) => Promise<AudioAnalysis> {
  return async (
    filePath: string,
    durationSeconds: number
  ): Promise<AudioAnalysis> => {
    try {
      const { stdout, stderr } = await runBinary(
        binary,
        [
          "-xerror",
          "-hide_banner",
          "-nostats",
          "-v",
          "level+info",
          "-i",
          filePath,
          "-vn",
          "-af",
          "silencedetect=noise=-50dB:d=2,volumedetect,astats=metadata=0:reset=0",
          "-f",
          "null",
          "-",
        ],
        resolveBinaryTimeoutMs(
          options.timeoutMs,
          durationSeconds,
          RECORDING_HEALTH_MEDIA_TIMEOUTS.audioMaxMs
        )
      );
      const error = analysisDecodeError("audio", stderr);
      if (error) throw error;
      return parseAudioAnalysisOutput(`${stdout}\n${stderr}`, durationSeconds);
    } catch (error) {
      if (error instanceof BinaryRunError) {
        const decodeError = analysisDecodeError("audio", error.stderr);
        if (decodeError) throw decodeError;
      }
      throw error;
    }
  };
}

export function createVideoAnalysisAdapter(
  binary: string,
  options: BinaryAdapterOptions = {}
): (
  filePath: string,
  durationSeconds: number
) => Promise<VideoAnalysis> {
  return async (
    filePath: string,
    durationSeconds: number
  ): Promise<VideoAnalysis> => {
    try {
      const { stdout, stderr } = await runBinary(
        binary,
        [
          "-xerror",
          "-hide_banner",
          "-nostats",
          "-v",
          "level+info",
          "-i",
          filePath,
          "-an",
          "-vf",
          "blackdetect=d=2:pix_th=0.10,freezedetect=n=-60dB:d=2",
          "-f",
          "null",
          "-",
        ],
        resolveBinaryTimeoutMs(
          options.timeoutMs,
          durationSeconds,
          RECORDING_HEALTH_MEDIA_TIMEOUTS.videoMaxMs
        )
      );
      const error = analysisDecodeError("video", stderr);
      if (error) throw error;
      return parseVideoAnalysisOutput(`${stdout}\n${stderr}`, durationSeconds);
    } catch (error) {
      if (error instanceof BinaryRunError) {
        const decodeError = analysisDecodeError("video", error.stderr);
        if (decodeError) throw decodeError;
      }
      throw error;
    }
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
  response.headers.forEach((value, key): void => {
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

export function resolveRecordingHealthBinaryPaths(
  options: { ffprobePath?: string; ffmpegPath?: string },
  env: Record<string, string | undefined>
): { ffprobePath: string; ffmpegPath: string } {
  return {
    ffprobePath:
      options.ffprobePath?.trim() || env.FFPROBE_PATH?.trim() || "ffprobe",
    ffmpegPath:
      options.ffmpegPath?.trim() || env.FFMPEG_PATH?.trim() || "ffmpeg",
  };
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
  const { ffprobePath, ffmpegPath } = resolveRecordingHealthBinaryPaths(
    options,
    process.env
  );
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
    getSignedPlaybackUrl: (
      key: string,
      contentType: string
    ): Promise<string> => getRecordingStreamUrl(key, contentType, 300),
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
export type FetchLike = (
  url: string,
  init?: RequestInit
) => Promise<Response>;

export function createEnvGatedFailureAlertSender(options: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
} = {}): (alert: RecordingHealthFailureAlert) => Promise<HealthAlertResult> {
  const env = options.env ?? process.env;
  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((url: string, init?: RequestInit): Promise<Response> => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 10_000;
  return async (
    alert: RecordingHealthFailureAlert
  ): Promise<HealthAlertResult> => {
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
        signal: AbortSignal.timeout(timeoutMs),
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
