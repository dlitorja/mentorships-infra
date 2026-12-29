import { describe, expect, it } from "vitest";
import { collectNeetoCalEmailSuppressionTriggerEnv } from "../../src/trigger-neetocal-email-suppression-env";

describe("collectNeetoCalEmailSuppressionTriggerEnv", () => {
  it("emits nothing by default so local env cannot overwrite the dashboard", () => {
    const out = collectNeetoCalEmailSuppressionTriggerEnv({
      NEETOCAL_EMAIL_SUPPRESSION_ENABLED: "true",
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST: "approved@example.test",
    });
    expect(out.entries).toEqual([]);
    expect(out.warnings).toEqual([]);
  });

  it("syncs enabled flag and sanitized exact allowlist when explicitly opted in", () => {
    const out = collectNeetoCalEmailSuppressionTriggerEnv({
      SYNC_NEETOCAL_EMAIL_SUPPRESSION_TO_TRIGGER: "1",
      NEETOCAL_EMAIL_SUPPRESSION_ENABLED: " TRUE ",
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST:
        " Approved@Example.TEST, second@example.test ",
    });
    expect(out.entries).toEqual([
      { name: "NEETOCAL_EMAIL_SUPPRESSION_ENABLED", value: "true" },
      {
        name: "NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST",
        value: "approved@example.test,second@example.test",
      },
    ]);
    expect(out.warnings).toEqual([]);
  });

  it("drops invalid and wildcard allowlist tokens and fails closed on empty result", () => {
    const out = collectNeetoCalEmailSuppressionTriggerEnv({
      SYNC_NEETOCAL_EMAIL_SUPPRESSION_TO_TRIGGER: "1",
      NEETOCAL_EMAIL_SUPPRESSION_ENABLED: "true",
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST: "*, @example.test, bad",
    });
    expect(out.entries).toEqual([
      { name: "NEETOCAL_EMAIL_SUPPRESSION_ENABLED", value: "true" },
      { name: "NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST", value: "" },
    ]);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).not.toContain("@example.test");
  });

  it("syncs an explicit disabled flag with an empty allowlist for cleanup", () => {
    const out = collectNeetoCalEmailSuppressionTriggerEnv({
      SYNC_NEETOCAL_EMAIL_SUPPRESSION_TO_TRIGGER: "1",
      NEETOCAL_EMAIL_SUPPRESSION_ENABLED: "false",
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST: "[SENSITIVE]",
    });
    expect(out.entries).toEqual([
      { name: "NEETOCAL_EMAIL_SUPPRESSION_ENABLED", value: "false" },
      { name: "NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST", value: "" },
    ]);
    expect(out.warnings).toHaveLength(1);
    expect(out.warnings[0]).not.toContain("[SENSITIVE]");
  });
});
