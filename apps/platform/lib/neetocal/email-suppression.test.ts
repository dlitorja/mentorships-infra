import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NEETOCAL_DUPLICATE_INVITE_DECISION,
  NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
  NEETOCAL_EMAIL_SUPPRESSION_ENV,
  NEETOCAL_VENDOR_EMAILS_TO_DISABLE,
  buildNeetoCalVendorNotificationPolicy,
  evaluateNeetoCalEmailSuppression,
  isNeetoCalEmailSuppressionEnabled,
  parseEmailSuppressionAllowlist,
  shouldSendHuckleberryEmail,
} from "./email-suppression";

describe("Huckleberry email suppression fallback", () => {
  beforeEach(() => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "");
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is default-off and a no-op even without an allowlist", () => {
    expect(isNeetoCalEmailSuppressionEnabled()).toBe(false);
    expect(shouldSendHuckleberryEmail("anyone@example.com")).toBe(true);
    expect(evaluateNeetoCalEmailSuppression({ recipient: "anyone@example.com" })).toEqual({
      allowed: true,
      suppressed: false,
      reason: "flag_off",
    });
  });

  it("parses exact comma/whitespace allowlist entries, lowercased and deduped", () => {
    expect(
      [...parseEmailSuppressionAllowlist("  Student@Example.com, second@example.com\nstudent@example.com ")]
    ).toEqual(["student@example.com", "second@example.com"]);
    expect([...parseEmailSuppressionAllowlist("*@example.com")]).toEqual([]);
    expect([...parseEmailSuppressionAllowlist("not-an-email, student@example.com")]).toEqual([
      "student@example.com",
    ]);
  });

  it("allows only exact allowlisted recipients when enabled", () => {
    const allowlistRaw = "student@example.com,instructor@example.com";
    expect(
      evaluateNeetoCalEmailSuppression({
        recipient: "STUDENT@example.com",
        enabled: true,
        allowlistRaw,
      })
    ).toEqual({ allowed: true, suppressed: false, reason: "allowlisted" });
    const denied = evaluateNeetoCalEmailSuppression({
      recipient: "other@example.com",
      enabled: true,
      allowlistRaw,
    });
    expect(denied).toEqual({
      allowed: false,
      suppressed: true,
      reason: "not_allowlisted",
    });
    // Decision object never echoes recipient PII.
    expect(JSON.stringify(denied).toLowerCase()).not.toContain("other@example.com");
  });

  it("fails closed when enabled with an empty, invalid, or wildcard allowlist", () => {
    for (const allowlistRaw of ["", "   ", "not-an-email", "*@example.com"]) {
      expect(
        evaluateNeetoCalEmailSuppression({
          recipient: "student@example.com",
          enabled: true,
          allowlistRaw,
        })
      ).toEqual({
        allowed: false,
        suppressed: true,
        reason: "empty_allowlist",
      });
    }
  });

  it("refuses missing/invalid recipients when enabled, even if allowlisted", () => {
    for (const recipient of ["", "   ", "not-an-email", null, undefined]) {
      expect(
        evaluateNeetoCalEmailSuppression({
          recipient,
          enabled: true,
          allowlistRaw: "student@example.com",
        })
      ).toEqual({
        allowed: false,
        suppressed: true,
        reason: "invalid_recipient",
      });
    }
  });

  it("reads the env kill switch and allowlist", () => {
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "true");
    vi.stubEnv(
      NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV,
      "student@example.com"
    );
    expect(isNeetoCalEmailSuppressionEnabled()).toBe(true);
    expect(shouldSendHuckleberryEmail("student@example.com")).toBe(true);
    expect(shouldSendHuckleberryEmail("real@example.com")).toBe(false);
    vi.stubEnv(NEETOCAL_EMAIL_SUPPRESSION_ENV, "false");
    expect(shouldSendHuckleberryEmail("real@example.com")).toBe(true);
  });
});

describe("NeetoCal vendor notification assumptions", () => {
  it("records the vendor emails to disable while Huckleberry/Resend remains email owner", () => {
    expect(NEETOCAL_VENDOR_EMAILS_TO_DISABLE).toEqual([
      "confirmation",
      "rescheduled",
      "cancelled",
    ]);
    const policy = buildNeetoCalVendorNotificationPolicy();
    expect(policy.huckleberryEmailOwner).toBe("resend");
    expect(policy.disableVendorEmails).toEqual([
      "confirmation",
      "rescheduled",
      "cancelled",
    ]);
    expect(policy.neetoCalApiEnforcesCutoff).toBe(false);
  });

  it("records Dee's accepted 2026-12-22 duplicate Google Calendar invite decision", () => {
    const { googleCalendarStudentInvite } =
      buildNeetoCalVendorNotificationPolicy();
    expect(NEETOCAL_DUPLICATE_INVITE_DECISION).toEqual({
      status: "accepted",
      acceptedOn: "2026-12-22",
      decidedBy: "dee_coordinator",
    });
    expect(googleCalendarStudentInvite).toMatchObject({
      disableableByVendor: false,
      role: "calendar_hold_only",
      authoritative: false,
      joinLinkSource: "huckleberry_confirmation_email",
      confirmationEmailMustContainJoinLink: true,
      decision: {
        status: "accepted",
        acceptedOn: "2026-12-22",
        decidedBy: "dee_coordinator",
      },
    });
    expect(googleCalendarStudentInvite.note).toMatch(
      /calendar hold/i
    );
    expect(googleCalendarStudentInvite.note).toMatch(
      /not an authoritative confirmation/i
    );
    expect(googleCalendarStudentInvite.note).toMatch(
      /Huckleberry\/Resend booking confirmation is authoritative/i
    );
    expect(googleCalendarStudentInvite.note).toMatch(
      /must contain the join link/i
    );
    expect(googleCalendarStudentInvite.note).toMatch(
      /must not treat the Google Calendar invite as authoritative/i
    );
    expect(googleCalendarStudentInvite.note).not.toMatch(
      /flagged|requires an explicit.*decision/i
    );
  });
});
