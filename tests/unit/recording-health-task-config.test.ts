import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

describe("recording-health Trigger task declaration safety", () => {
  const files = [
    "src/trigger/recording-health-check.ts",
    "src/trigger/recording-health-sweep.ts",
    "src/trigger/recording-health-digest.ts",
  ];

  it("declares plain tasks only: no schedules.task, no live cron, no Schedule API call", () => {
    for (const file of files) {
      const source = readRepoFile(file);
      expect(source, file).not.toMatch(/schedules\.task\s*\(/);
      expect(source, file).not.toMatch(/^\s*cron\s*:/m);
      expect(source, file).not.toMatch(/schedules\.create\s*\(/);
      expect(source, file).not.toMatch(/schedule\s*created\s*:\s*true/i);
      expect(source, file).toContain('from "@trigger.dev/sdk"');
    }
    const sweep = readRepoFile("src/trigger/recording-health-sweep.ts");
    expect(sweep).toContain('id: "recording-health-new-sweep"');
    expect(sweep).toContain('id: "recording-health-daily-catchup"');
    expect(sweep).toContain("scheduleCreated: false");
    expect(sweep).toContain("concurrency: recordingHealthSweepLimit");
    expect(sweep).toContain("recordingHealthSweepSelection");
    const digest = readRepoFile("src/trigger/recording-health-digest.ts");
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
