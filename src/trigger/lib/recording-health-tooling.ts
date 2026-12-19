/**
 * Staging-only tooling probe helpers for the recording health check.
 *
 * This module never touches B2/Convex or writes files. It only reports the
 * runtime Node version and whether the FFmpeg/FFprobe binaries configured for
 * the Trigger deployment are executable, along with their exact version lines.
 */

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

export function parseToolingVersionLine(output: string): string | null {
  const line = output
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find((value) => value.length > 0);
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
  run: ToolingCommandRunner;
}): Promise<ToolingBinaryProbe> {
  try {
    const result = await params.run(params.path, ["-version"]);
    if (result.exitCode !== 0) {
      const detail = parseToolingVersionLine(result.stderr);
      return {
        name: params.name,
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
      path: params.path,
      available: versionLine !== null,
      versionLine,
      version,
      error: versionLine === null ? "version output was empty" : null,
    };
  } catch (error) {
    return {
      name: params.name,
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
  const ffmpegPath = params.env.FFMPEG_PATH?.trim() || "ffmpeg";
  const ffprobePath = params.env.FFPROBE_PATH?.trim() || "ffprobe";
  const checkedAt = (params.now ?? (() => new Date()))().toISOString();
  const ffmpeg = await probeToolingBinary({
    name: "ffmpeg",
    path: ffmpegPath,
    run: params.run,
  });
  const ffprobe = await probeToolingBinary({
    name: "ffprobe",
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
