import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

describe("recording-health Trigger task declaration safety", () => {
  const sweepFile = "src/trigger/recording-health-sweep.ts";
  const digestFile = "src/trigger/recording-health-digest.ts";
  const checkFile = "src/trigger/recording-health-check.ts";

  it("keeps the per-recording check as a manual-only plain task with no cron or Schedule API call", () => {
    const check = readRepoFile(checkFile);
    expect(check).toMatch(/export const recordingHealthCheck = task\(/);
    expect(check).not.toMatch(/schedules\.task\s*\(/);
    expect(check).not.toMatch(/^\s*cron\s*:/m);
    expect(check).not.toMatch(/schedules\.create\s*\(/);
    expect(check).toContain('from "@trigger.dev/sdk"');
  });

  it("declares the three orchestration tasks schedulable via schedules.task without declarative cron or runtime schedule creation", () => {
    for (const file of [sweepFile, digestFile]) {
      const source = readRepoFile(file);
      expect(source, file).toContain('from "@trigger.dev/sdk"');
      expect(source, file).toMatch(
        /^export const \w+ = schedules\.task\s*\(\s*\{/m
      );
      expect(source, file).not.toMatch(/^\s*cron\s*:/m);
      expect(source, file).not.toMatch(/schedules\.create\s*\(/);
      expect(source, file).not.toMatch(/schedule\s*created\s*:\s*true/i);
    }
    const sweep = readRepoFile(sweepFile);
    expect(
      sweep.match(/^export const \w+ = schedules\.task\s*\(\s*\{/gm)
    ).toHaveLength(2);
    expect(sweep).toContain('id: "recording-health-new-sweep"');
    expect(sweep).toContain('id: "recording-health-daily-catchup"');
    expect(sweep).toContain("scheduleCreated: false");
    expect(sweep).toContain("concurrency: recordingHealthSweepLimit");
    expect(sweep).toContain("recordingHealthSweepSelection");
    expect(sweep).toContain("normalizeRecordingHealthSweepTaskPayload");
    const digest = readRepoFile(digestFile);
    expect(digest).toContain(
      'export const recordingHealthDigest = schedules.task({'
    );
    expect(digest).toContain('id: "recording-health-digest"');
    expect(digest).toContain("shouldRetryRecordingHealthDigestDelivery");
  });

  it("binds the approved retry 3/backoff and max-2 concurrency constants to the check task", () => {
    const check = readRepoFile("src/trigger/recording-health-check.ts");
    expect(check).toContain("retry: RECORDING_HEALTH_CHECK_RETRY");
    expect(check).toContain("concurrency: RECORDING_HEALTH_CHECK_CONCURRENCY");
    expect(check).toContain("shouldRetryRecordingHealthResult");
    expect(check).toContain("ctx.attempt.number");
    expect(check).toContain("disableLegacyFailureAlert");
    expect(check).toContain("metadataSource === \"read_only_metadata\"");
    expect(check).toContain("sendFailureAlert: undefined");
    const retryIndex = check.indexOf("shouldRetryRecordingHealthResult({");
    const legacyIndex = check.indexOf(
      "applyRecordingHealthLegacyFailureAlert({"
    );
    expect(retryIndex).toBeGreaterThanOrEqual(0);
    expect(legacyIndex).toBeGreaterThan(retryIndex);
    expect(check).not.toMatch(/RECORDING_HEALTH_ALERT_EMAIL/);
    expect(check).not.toMatch(/api\.resend\.com/);
  });
});
