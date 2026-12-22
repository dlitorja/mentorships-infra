import {
  getNeetoCalEmailSuppressionAllowlistRaw,
  isNeetoCalEmailSuppressionEnvEnabled,
} from "./config";

/**
 * Huckleberry-side email/invite suppression fallback (N3-A, staging/test-only).
 *
 * Default OFF: when `NEETOCAL_EMAIL_SUPPRESSION_ENABLED` is not literally
 * "true", every evaluation is an allow/no-op and existing behavior is
 * unchanged. When enabled, only exact addresses in the comma-separated
 * `NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST` may receive Huckleberry booking /
 * session-change / reminder emails. Unknown, empty, or wildcard-only
 * allowlists fail closed (no sends).
 *
 * This module never logs recipient addresses and is pure/deterministic for
 * fixture tests. It does not call any vendor API and does not inspect email
 * content. Vendor-side calendar invites/reminders cannot be recalled by
 * Huckleberry code: that limitation is documented in the PR/report; this
 * guard protects Huckleberry-controlled notification paths only.
 *
 * NeetoCal vendor answers (Sagar Anadkat, 2026-12-21):
 * - Disable NeetoCal confirmation, rescheduled, and cancelled emails;
 *   Huckleberry/Resend remains the booking email owner.
 * - The Google Calendar student invite CANNOT be disabled by the vendor.
 *   That leaves a possible duplicate invite (Huckleberry confirmation email
 *   plus Google Calendar invite) explicitly flagged for Dee/coordinator; do
 *   not claim it can be disabled.
 */

export const NEETOCAL_EMAIL_SUPPRESSION_ENV =
  "NEETOCAL_EMAIL_SUPPRESSION_ENABLED" as const;
export const NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST_ENV =
  "NEETOCAL_EMAIL_SUPPRESSION_ALLOWLIST" as const;

export const NEETOCAL_VENDOR_EMAILS_TO_DISABLE = [
  "confirmation",
  "rescheduled",
  "cancelled",
] as const;

export type NeetoCalVendorEmailType =
  (typeof NEETOCAL_VENDOR_EMAILS_TO_DISABLE)[number];

export type NeetoCalVendorNotificationPolicy = {
  huckleberryEmailOwner: "resend";
  disableVendorEmails: readonly NeetoCalVendorEmailType[];
  googleCalendarStudentInvite: {
    disableableByVendor: false;
    duplicateInviteRequiresDecision: true;
    decisionOwner: "dee_coordinator";
    note: string;
  };
  neetoCalApiEnforcesCutoff: false;
};

/**
 * Declarative vendor-answer policy for NeetoCal notification ownership.
 * Used by design notes/tests; actual vendor toggles are configured in the
 * NeetoCal template/workspace UI (no API support assumed here) and no live
 * vendor call is made by this module.
 */
export function buildNeetoCalVendorNotificationPolicy(): NeetoCalVendorNotificationPolicy {
  return {
    huckleberryEmailOwner: "resend",
    disableVendorEmails: NEETOCAL_VENDOR_EMAILS_TO_DISABLE,
    googleCalendarStudentInvite: {
      disableableByVendor: false,
      duplicateInviteRequiresDecision: true,
      decisionOwner: "dee_coordinator",
      note:
        "Google Calendar student invite cannot be disabled by NeetoCal; duplicate invite risk (Huckleberry confirmation email plus Google Calendar invite) requires an explicit Dee/coordinator decision.",
    },
    neetoCalApiEnforcesCutoff: false,
  };
}

export type EmailSuppressionReason =
  | "flag_off"
  | "allowlisted"
  | "empty_allowlist"
  | "invalid_recipient"
  | "not_allowlisted";

export type EmailSuppressionDecision = {
  allowed: boolean;
  suppressed: boolean;
  reason: EmailSuppressionReason;
};

export type EmailSuppressionEvaluationArgs = {
  recipient?: string | null;
  enabled?: boolean;
  allowlistRaw?: string | null;
};

const EXACT_EMAIL_PATTERN = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

function normalizeRecipient(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Parses an allowlist of exact email addresses. Entries are comma/whitespace
 * separated, trimmed, and lowercased. Wildcards or invalid entries are never
 * accepted; a wildcard-only/invalid allowlist becomes an empty set (fail
 * closed when suppression is enabled).
 */
export function parseEmailSuppressionAllowlist(
  raw: string | null | undefined
): ReadonlySet<string> {
  if (!raw) return new Set<string>();
  const allowlist = new Set<string>();
  for (const token of raw.split(/[\s,]+/)) {
    const candidate = normalizeRecipient(token);
    if (!candidate) continue;
    if (candidate.includes("*")) continue;
    if (!EXACT_EMAIL_PATTERN.test(candidate)) continue;
    allowlist.add(candidate);
  }
  return allowlist;
}

export function isNeetoCalEmailSuppressionEnabled(): boolean {
  return isNeetoCalEmailSuppressionEnvEnabled();
}

export function getNeetoCalEmailSuppressionAllowlist(): string {
  return getNeetoCalEmailSuppressionAllowlistRaw();
}

/**
 * Evaluates whether a Huckleberry-controlled email may be sent to `recipient`.
 * No recipient address is included in the decision object.
 */
export function evaluateNeetoCalEmailSuppression(
  args: EmailSuppressionEvaluationArgs = {}
): EmailSuppressionDecision {
  const enabled = args.enabled ?? isNeetoCalEmailSuppressionEnabled();
  if (!enabled) {
    return { allowed: true, suppressed: false, reason: "flag_off" };
  }

  const allowlistRaw =
    args.allowlistRaw !== undefined
      ? args.allowlistRaw
      : getNeetoCalEmailSuppressionAllowlist();
  const allowlist = parseEmailSuppressionAllowlist(allowlistRaw);
  if (allowlist.size === 0) {
    return { allowed: false, suppressed: true, reason: "empty_allowlist" };
  }

  const recipient = normalizeRecipient(args.recipient ?? "");
  if (!recipient || !EXACT_EMAIL_PATTERN.test(recipient)) {
    return { allowed: false, suppressed: true, reason: "invalid_recipient" };
  }

  if (!allowlist.has(recipient)) {
    return { allowed: false, suppressed: true, reason: "not_allowlisted" };
  }

  return { allowed: true, suppressed: false, reason: "allowlisted" };
}

/** Convenience boolean guard used by notification tasks/routes. */
export function shouldSendHuckleberryEmail(recipient: string | null | undefined): boolean {
  return evaluateNeetoCalEmailSuppression({ recipient }).allowed;
}
