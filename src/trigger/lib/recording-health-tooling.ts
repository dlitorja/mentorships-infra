/**
 * Staging-only tooling probe helpers for the recording health check.
 *
 * This module never touches B2/Convex or writes files. It only reports the
 * runtime Node version and whether the FFmpeg/FFprobe binaries configured for
 * the Trigger deployment are executable, along with their exact version lines.
 */

import { execFile } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_TOOLING_TIMEOUT_MS = 15_000;
const DEFAULT_TOOLING_MAX_BUFFER = 1024 * 1024;
const MAX_ERROR_DETAIL_LENGTH = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outputString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return "";
}

export function createToolingCommandRunner(options: {
  timeoutMs?: number;
  maxBuffer?: number;
} = {}): ToolingCommandRunner {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TOOLING_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_TOOLING_MAX_BUFFER;
  return async (file: string, args: string[]): Promise<CommandOutput> => {
    try {
      const result = await execFileAsync(file, args, {
        encoding: "utf8",
        maxBuffer,
        timeout: timeoutMs,
      });
      return {
        stdout: outputString(result.stdout),
        stderr: outputString(result.stderr),
        exitCode: 0,
      };
    } catch (error) {
      const details = isRecord(error) ? error : null;
      const stderr = details ? outputString(details.stderr).trim() : "";
      const message =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : "";
      const detail = stderr || message || "unknown command error";
      return {
        stdout: details ? outputString(details.stdout) : "",
        stderr: detail.slice(0, MAX_ERROR_DETAIL_LENGTH),
        exitCode:
          details && typeof details.code === "number" ? details.code : 1,
      };
    }
  };
}

export type CommandOutput = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type ToolingCommandRunner = (
  file: string,
  args: string[]
) => Promise<CommandOutput>;

export type ToolingBinaryProbe = {
  name: "ffmpeg" | "ffprobe";
  configuredPath: string;
  path: string;
  available: boolean;
  versionLine: string | null;
  version: string | null;
  error: string | null;
};

export type RecordingHealthToolingProbeResult = {
  ok: boolean;
  checkedAt: string;
  runtime: {
    node: string;
    platform: string;
    arch: string;
    triggerDeploymentVersion: string | null;
  };
  paths: {
    ffmpeg: string;
    ffprobe: string;
  };
  ffmpeg: ToolingBinaryProbe;
  ffprobe: ToolingBinaryProbe;
  alertsEnabled: boolean;
};

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutablePath(
  file: string,
  env: Record<string, string | undefined>
): string | null {
  if (file.includes("/")) {
    return isExecutableFile(file) ? path.resolve(file) : null;
  }
  const pathValue = env.PATH?.trim() ?? "";
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, file);
    if (isExecutableFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

export function parseToolingVersionLine(output: string): string | null {
  const line = output
    .split(/\r?\n/)
    .map((value): string => value.trim())
    .find((value): boolean => value.length > 0);
  return line ?? null;
}

export function parseToolingVersion(
  versionLine: string | null
): string | null {
  if (!versionLine) return null;
  const match = versionLine.match(/version\s+(\S+)/i);
  return match ? match[1] : null;
}

export async function probeToolingBinary(params: {
  name: "ffmpeg" | "ffprobe";
  path: string;
  configuredPath?: string;
  run: ToolingCommandRunner;
}): Promise<ToolingBinaryProbe> {
  const configuredPath = params.configuredPath ?? params.path;
  try {
    const result = await params.run(params.path, ["-version"]);
    if (result.exitCode !== 0) {
      const detail = parseToolingVersionLine(result.stderr);
      return {
        name: params.name,
        configuredPath,
        path: params.path,
        available: false,
        versionLine: parseToolingVersionLine(result.stdout || result.stderr),
        version: null,
        error: detail
          ? `exit code ${result.exitCode}: ${detail}`
          : `exit code ${result.exitCode}`,
      };
    }
    const versionLine = parseToolingVersionLine(result.stdout || result.stderr);
    const version = parseToolingVersion(versionLine);
    return {
      name: params.name,
      configuredPath,
      path: params.path,
      available: versionLine !== null,
      versionLine,
      version,
      error: versionLine === null ? "version output was empty" : null,
    };
  } catch (error) {
    return {
      name: params.name,
      configuredPath,
      path: params.path,
      available: false,
      versionLine: null,
      version: null,
      error:
        error instanceof Error
          ? error.message.slice(0, 500)
          : String(error).slice(0, 500),
    };
  }
}

export async function runRecordingHealthToolingProbe(params: {
  env: Record<string, string | undefined>;
  run: ToolingCommandRunner;
  now?: () => Date;
}): Promise<RecordingHealthToolingProbeResult> {
  const configuredFfmpegPath = params.env.FFMPEG_PATH?.trim() || "ffmpeg";
  const configuredFfprobePath = params.env.FFPROBE_PATH?.trim() || "ffprobe";
  const ffmpegPath =
    resolveExecutablePath(configuredFfmpegPath, params.env) ??
    configuredFfmpegPath;
  const ffprobePath =
    resolveExecutablePath(configuredFfprobePath, params.env) ??
    configuredFfprobePath;
  const checkedAt = (
    params.now ?? ((): Date => new Date())
  )().toISOString();
  const ffmpeg = await probeToolingBinary({
    name: "ffmpeg",
    configuredPath: configuredFfmpegPath,
    path: ffmpegPath,
    run: params.run,
  });
  const ffprobe = await probeToolingBinary({
    name: "ffprobe",
    configuredPath: configuredFfprobePath,
    path: ffprobePath,
    run: params.run,
  });
  return {
    ok: ffmpeg.available && ffprobe.available,
    checkedAt,
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      triggerDeploymentVersion:
        params.env.TRIGGER_DEPLOYMENT_VERSION?.trim() || null,
    },
    paths: {
      ffmpeg: ffmpegPath,
      ffprobe: ffprobePath,
    },
    ffmpeg,
    ffprobe,
    alertsEnabled: params.env.RECORDING_HEALTH_ALERTS_ENABLED === "true",
  };
}
