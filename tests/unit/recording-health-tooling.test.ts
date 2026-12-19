import {
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createToolingCommandRunner,
  parseToolingVersion,
  parseToolingVersionLine,
  probeToolingBinary,
  resolveExecutablePath,
  runRecordingHealthToolingProbe,
  type CommandOutput,
} from "../../src/trigger/lib/recording-health-tooling";

const fixedNow = (): Date => new Date("2026-12-19T00:00:00.000Z");

describe("recording health tooling probe", (): void => {
  it("parses the first non-empty version line and token", (): void => {
    expect(
      parseToolingVersionLine(
        "\nffmpeg version 7.1-static https://johnvansickle.com/ffmpeg/\nbuilt with gcc\n"
      )
    ).toBe("ffmpeg version 7.1-static https://johnvansickle.com/ffmpeg/");
    expect(parseToolingVersion("ffprobe version 7.1-static Copyright")).toBe(
      "7.1-static"
    );
    expect(parseToolingVersion("unexpected output")).toBeNull();
    expect(parseToolingVersion(null)).toBeNull();
  });

  it("resolves executable paths from PATH or absolute paths", (): void => {
    const nodeDirectory = path.dirname(process.execPath);
    const nodeName = path.basename(process.execPath);
    expect(
      resolveExecutablePath(nodeName, { PATH: nodeDirectory })
    ).toBe(process.execPath);
    expect(resolveExecutablePath(process.execPath, {})).toBe(
      process.execPath
    );
    expect(
      resolveExecutablePath("/nonexistent/recording-health-ffmpeg", {})
    ).toBeNull();
    expect(resolveExecutablePath("missing-binary", { PATH: nodeDirectory })).toBeNull();
  });

  it("reports both binary versions and configured paths", async (): Promise<void> => {
    const tempDirectory = mkdtempSync(
      path.join(os.tmpdir(), "recording-health-tooling-test-")
    );
    try {
      const ffmpegPath = path.join(tempDirectory, "ffmpeg-test");
      const ffprobePath = path.join(tempDirectory, "ffprobe-test");
      writeFileSync(ffmpegPath, "");
      writeFileSync(ffprobePath, "");
      chmodSync(ffmpegPath, 0o755);
      chmodSync(ffprobePath, 0o755);
      const result = await runRecordingHealthToolingProbe({
        env: {
          PATH: tempDirectory,
          FFMPEG_PATH: "ffmpeg-test",
          FFPROBE_PATH: "ffprobe-test",
          TRIGGER_DEPLOYMENT_VERSION: "20261219.1",
        },
        now: fixedNow,
        run: async (
          file: string,
          args: string[]
        ): Promise<CommandOutput> => {
          expect(args).toEqual(["-version"]);
          if (file === ffmpegPath) {
            return {
              stdout: "ffmpeg version 7.1-static Copyright\n",
              stderr: "",
              exitCode: 0,
            };
          }
          if (file === ffprobePath) {
            return {
              stdout: "ffprobe version 7.1-probe Copyright\n",
              stderr: "",
              exitCode: 0,
            };
          }
          throw new Error(`unexpected binary path: ${file}`);
        },
      });
      expect(result.ok).toBe(true);
      expect(result.checkedAt).toBe("2026-12-19T00:00:00.000Z");
      expect(result.paths).toEqual({
        ffmpeg: ffmpegPath,
        ffprobe: ffprobePath,
      });
      expect(result.ffmpeg).toMatchObject({
        configuredPath: "ffmpeg-test",
        path: ffmpegPath,
        available: true,
        version: "7.1-static",
        error: null,
      });
      expect(result.ffprobe).toMatchObject({
        configuredPath: "ffprobe-test",
        path: ffprobePath,
        available: true,
        version: "7.1-probe",
        error: null,
      });
      expect(result.runtime.triggerDeploymentVersion).toBe("20261219.1");
      expect(result.alertsEnabled).toBe(false);
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  });

  it("fails closed when a binary is missing or exits non-zero", async (): Promise<void> => {
    const result = await runRecordingHealthToolingProbe({
      env: { PATH: "" },
      now: fixedNow,
      run: async (file: string): Promise<CommandOutput> => {
        if (file === "ffprobe") {
          return { stdout: "", stderr: "not found", exitCode: 127 };
        }
        throw new Error("spawn ffmpeg ENOENT");
      },
    });
    expect(result.ok).toBe(false);
    expect(result.ffmpeg.available).toBe(false);
    expect(result.ffmpeg.error).toContain("ENOENT");
    expect(result.ffprobe.available).toBe(false);
    expect(result.ffprobe.error).toBe("exit code 127: not found");
  });

  it("marks empty version output as unavailable", async (): Promise<void> => {
    const probe = await probeToolingBinary({
      name: "ffmpeg",
      path: process.execPath,
      run: async (): Promise<CommandOutput> => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
      }),
    });
    expect(probe.available).toBe(false);
    expect(probe.error).toBe("version output was empty");
  });

  it("surfaces spawn errors through the real command runner", async (): Promise<void> => {
    const missingPath = "/nonexistent/recording-health-tooling-probe-ffmpeg";
    const probe = await probeToolingBinary({
      name: "ffmpeg",
      path: missingPath,
      run: createToolingCommandRunner({ timeoutMs: 5_000 }),
    });
    expect(probe.available).toBe(false);
    expect(probe.error).toContain("ENOENT");
    expect(probe.path).toBe(missingPath);
  });
});
