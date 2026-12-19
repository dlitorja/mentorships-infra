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
    const nodeDirectory = path.dirname(process.execPath);
    const nodeName = path.basename(process.execPath);
    const result = await runRecordingHealthToolingProbe({
      env: {
        PATH: nodeDirectory,
        FFMPEG_PATH: nodeName,
        FFPROBE_PATH: nodeName,
        TRIGGER_DEPLOYMENT_VERSION: "20261219.1",
      },
      now: fixedNow,
      run: async (
        file: string,
        args: string[]
      ): Promise<CommandOutput> => {
        expect(args).toEqual(["-version"]);
        expect(file).toBe(process.execPath);
        return {
          stdout:
            "ffmpeg version 7.1-static Copyright\n",
          stderr: "",
          exitCode: 0,
        };
      },
    });
    expect(result.ok).toBe(true);
    expect(result.checkedAt).toBe("2026-12-19T00:00:00.000Z");
    expect(result.paths).toEqual({
      ffmpeg: process.execPath,
      ffprobe: process.execPath,
    });
    expect(result.ffmpeg).toMatchObject({
      configuredPath: nodeName,
      path: process.execPath,
      available: true,
      version: "7.1-static",
      error: null,
    });
    expect(result.ffprobe).toMatchObject({
      configuredPath: nodeName,
      path: process.execPath,
      available: true,
      version: "7.1-static",
      error: null,
    });
    expect(result.runtime.triggerDeploymentVersion).toBe("20261219.1");
    expect(result.alertsEnabled).toBe(false);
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
