/**
 * Pure digest/message builders and failure-signature helpers for Tech Queue
 * #52 ops-only recording-health rollout.
 *
 * Digest content is derived only from already-sanitized stored result rows and
 * is sanitized again before truncation, so no raw recording keys, signed URLs,
 * PII, tokens, or media can enter Discord payloads or ops alert rows.
 */

import {
  RECORDING_HEALTH_DAY_MS,
  RECORDING_HEALTH_SHADOW_DAYS,
  RECORDING_HEALTH_SHADOW_MS,
  sanitizeRecordingHealthCheckId,
  sanitizeRecordingHealthText,
  type StoredHealthCheckOutcome,
  type StoredHealthStatus,
  type StoredRecordingHealthCheck,
} from "./recordingHealthPolicy";

export const RECORDING_HEALTH_DIGEST_MAX_CHARS = 1900;

export type RecordingHealthDigestResult = {
  sessionIdRef: string;
  recordingKeyHash: string;
  status: StoredHealthStatus;
  checks: StoredRecordingHealthCheck[];
  checkedAt?: number;
};

export type RecordingHealthDigestInput = {
  day: string;
  windowStart: number;
  windowEnd: number;
  results: RecordingHealthDigestResult[];
  shadowStartedAt: number;
  shadowComplete: boolean;
  discordHardFailuresAllowed: boolean;
  deployment: { environment: string; host: string };
};

function formatStamp(ms: number): string {
  const date = new Date(ms);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())} ${two(
    date.getUTCHours()
  )}:${two(date.getUTCMinutes())}Z`;
}

function countStatuses(results: RecordingHealthDigestResult[]): {
  pass: number;
  warn: number;
  fail: number;
} {
  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const result of results) {
    counts[result.status] += 1;
  }
  return counts;
}

export function failureSignatureForRecordingHealth(result: {
  checks: StoredRecordingHealthCheck[];
}): string {
  const failedIds = Array.from(
    new Set(
      result.checks
        .filter((check) => check.outcome === "fail")
        .map((check) => sanitizeRecordingHealthCheckId(check.id))
    )
  ).sort();
  return failedIds.length > 0 ? failedIds.join("+") : "unknown";
}

const TRANSIENT_TOOL_ERROR_PATTERN =
  /\b(?:timed out|timeout|ENOENT|EACCES|EPERM|ENOSPC|EMFILE|EAGAIN|ECONNRESET|ETIMEDOUT)\b|spawn .*(?:ENOENT|EACCES|EPERM)/i;

function isInfrastructureFailureCheck(
  check: StoredRecordingHealthCheck
): boolean {
  if (check.outcome !== "fail") return false;
  const id = sanitizeRecordingHealthCheckId(check.id);
  const reason = check.reason;
  switch (id) {
    case "b2_object_exists":
      return /B2 HEAD failed/i.test(reason);
    case "playback_signed_url":
      return /signed playback URL failed/i.test(reason);
    case "playback_range":
      return /range request failed/i.test(reason);
    case "temp_copy_download":
      return (
        /createTempDir failed/i.test(reason) ||
        (/temporary copy download failed/i.test(reason) &&
          (/(?:timed out|HTTP 5\d\d|network|fetch failed|ECONN|ETIMEDOUT)/i.test(
            reason
          ) ||
            TRANSIENT_TOOL_ERROR_PATTERN.test(reason)))
      );
    case "ffprobe_container":
      // Broken/corrupt media (e.g. "moov atom not found") is a content
      // failure, not a tooling outage. Only timeout/spawn/tool errors count.
      return (
        /FFprobe failed/i.test(reason) &&
        TRANSIENT_TOOL_ERROR_PATTERN.test(reason)
      );
    case "decode_samples":
    case "audio_silence":
    case "audio_clipping":
    case "video_black":
    case "video_frozen":
      return (
        /(?:analysis|decode) failed|decode failed at/i.test(reason) &&
        TRANSIENT_TOOL_ERROR_PATTERN.test(reason)
      );
    case "temp_cleanup":
      return /cleanup failed/i.test(reason);
    case "task_execution":
      return true;
    default:
      return false;
  }
}

/**
 * Classify failures that indicate infrastructure/tooling problems rather than
 * a specific bad recording (e.g. Step74's content-level audio_silence failure
 * or a truncated MP4 FFprobe parse failure are NOT infrastructure). Used by
 * the systemic circuit breaker.
 */
export function isRecordingHealthInfrastructureFailure(result: {
  checks: StoredRecordingHealthCheck[];
}): boolean {
  return result.checks.some(isInfrastructureFailureCheck);
}

function warningSignatureForRecordingHealth(result: {
  checks: StoredRecordingHealthCheck[];
}): string {
  const warningIds = Array.from(
    new Set(
      result.checks
        .filter((check) => check.outcome === "warn")
        .map((check) => sanitizeRecordingHealthCheckId(check.id))
    )
  ).sort();
  return warningIds.length > 0 ? warningIds.join("+") : "unknown";
}

function compactRecordingKeyHash(value: string): string {
  const match = /^sha256:([a-f0-9]{64})$/.exec(value);
  if (match) {
    return `sha256:${match[1].slice(0, 12)}…${match[1].slice(-4)}`;
  }
  return sanitizeRecordingHealthText(value, 24);
}

type DigestOutcomeGroup = {
  signature: string;
  count: number;
  summary: string;
};

function formatGroupSummary(
  checks: StoredRecordingHealthCheck[],
  maxReasonChars: number
): string {
  const reasonsByIds = new Map<string, string[]>();
  for (const check of checks) {
    const id = sanitizeRecordingHealthCheckId(check.id);
    const reason = sanitizeRecordingHealthText(check.reason, maxReasonChars);
    const ids = reasonsByIds.get(reason) ?? [];
    if (!ids.includes(id)) ids.push(id);
    reasonsByIds.set(reason, ids);
  }
  return Array.from(reasonsByIds.entries())
    .map(([reason, ids]): string => `${ids.sort().join("+")}: ${reason}`)
    .join("; ");
}

function groupOutcomeResults(
  results: RecordingHealthDigestResult[],
  outcome: StoredHealthCheckOutcome
): DigestOutcomeGroup[] {
  const groups = new Map<
    string,
    { count: number; checks: StoredRecordingHealthCheck[] }
  >();
  for (const result of results) {
    if (result.status !== outcome) continue;
    const outcomeChecks = result.checks.filter(
      (check) => check.outcome === outcome
    );
    if (outcomeChecks.length === 0) continue;
    const signature =
      outcome === "fail"
        ? failureSignatureForRecordingHealth(result)
        : warningSignatureForRecordingHealth(result);
    const existing = groups.get(signature);
    if (existing) {
      existing.count += 1;
    } else {
      groups.set(signature, { count: 1, checks: outcomeChecks });
    }
  }
  return Array.from(groups.entries())
    .map(([signature, group]): DigestOutcomeGroup => ({
      signature,
      count: group.count,
      summary: formatGroupSummary(group.checks, 80),
    }))
    .sort(
      (a, b) =>
        b.count - a.count || a.signature.localeCompare(b.signature)
    );
}

function formatGroupLine(group: DigestOutcomeGroup): string {
  const countLabel = group.count > 1 ? ` ×${group.count} (e.g.)` : "";
  const duplicatePrefix = `${group.signature}: `;
  const summary = group.summary.startsWith(duplicatePrefix)
    ? group.summary.slice(duplicatePrefix.length)
    : group.summary;
  return `- ${group.signature}${countLabel}: ${summary}`;
}

/**
 * Ops-only digest. Includes both warnings (digest-only) and hard failures
 * (including the known Step74 silent-audio candidate when checked) so nothing
 * is hidden/suppressed during the 7-day digest-only shadow or afterward.
 * During the shadow, hard failures are explicitly labeled as held from Discord.
 * Failure/warning groups surface every signature and count even when the
 * compact per-result list is bounded by Discord's message limit.
 */
export function buildRecordingHealthDigestMessage(
  input: RecordingHealthDigestInput
): string {
  const counts = countStatuses(input.results);
  const shadowAgeMs = Math.max(0, input.windowEnd - input.shadowStartedAt);
  const shadowAgeDays = Math.floor(shadowAgeMs / RECORDING_HEALTH_DAY_MS);
  const shadowLabel = input.shadowComplete
    ? `complete (>=${RECORDING_HEALTH_SHADOW_DAYS}d digest-only); Discord hard-failure alerts ${
        input.discordHardFailuresAllowed ? "eligible" : "not enabled"
      }; warnings digest-only`
    : `digest-only day ${Math.min(
        RECORDING_HEALTH_SHADOW_DAYS - 1,
        shadowAgeDays
      )}/${RECORDING_HEALTH_SHADOW_DAYS} (${
        input.windowEnd < input.shadowStartedAt + RECORDING_HEALTH_SHADOW_MS
          ? "in progress"
          : "incomplete"
      }); hard failures held from Discord during shadow`;

  const headerLines = [
    `📋 RECORDING HEALTH DIGEST · ${input.day} · ops-only`,
    `Window: last 24h (${formatStamp(input.windowStart)}–${formatStamp(
      input.windowEnd
    )})`,
    `Results: ${input.results.length} total · ${counts.pass} pass · ${
      counts.warn
    } warn · ${counts.fail} fail`,
    `Shadow: ${shadowLabel}`,
  ];

  const footerLines = [
    "Ops-only; no student/instructor notifications; no recordings hidden/removed.",
    `env: ${sanitizeRecordingHealthText(
      input.deployment.environment,
      80
    )} · ${sanitizeRecordingHealthText(input.deployment.host, 120)}`,
  ];

  const failureGroups = groupOutcomeResults(input.results, "fail");
  const warningGroups = groupOutcomeResults(input.results, "warn");
  const failureResults = input.results.filter(
    (result) => result.status === "fail"
  );
  const warningResults = input.results.filter(
    (result) => result.status === "warn"
  );

  const buildResultLines = (
    results: RecordingHealthDigestResult[],
    outcome: "fail" | "warn",
    compact: boolean
  ): string[] =>
    results.map((result): string => {
      const signature =
        outcome === "fail"
          ? failureSignatureForRecordingHealth(result)
          : warningSignatureForRecordingHealth(result);
      const keyHash = compact
        ? compactRecordingKeyHash(result.recordingKeyHash)
        : sanitizeRecordingHealthText(result.recordingKeyHash, 80);
      return `- ${sanitizeRecordingHealthText(
        result.sessionIdRef,
        40
      )} ${keyHash} · ${signature}${outcome === "warn" ? " [digest-only]" : ""}`;
    });

  const failureGroupLines = failureGroups.map(formatGroupLine);
  const warningGroupLines = warningGroups.map(formatGroupLine);
  const failureDetailHeader = `Hard failures (${counts.fail}):`;
  const warningDetailHeader = `Warnings (digest-only) (${counts.warn}):`;

  const assemble = (
    compact: boolean,
    failureLines: string[],
    omittedFailures: number,
    warningDetails: "all" | "summary-only"
  ): string => {
    const lines: string[] = [...headerLines];
    if (failureGroups.length > 0) {
      lines.push("Failure groups:", ...failureGroupLines);
    }
    lines.push(failureDetailHeader);
    if (failureLines.length === 0) {
      lines.push("- none");
    } else {
      lines.push(...failureLines);
    }
    if (omittedFailures > 0) {
      lines.push(
        `- +${omittedFailures} more failure result(s) not listed; failure groups above contain all signatures/counts`
      );
    }
    if (warningGroups.length > 0) {
      lines.push("Warning groups (digest-only):", ...warningGroupLines);
    }
    lines.push(warningDetailHeader);
    if (warningResults.length === 0) {
      lines.push("- none");
    } else if (warningDetails === "summary-only") {
      lines.push("- see warning groups above");
    } else {
      lines.push(...buildResultLines(warningResults, "warn", compact));
    }
    lines.push(...footerLines);
    return lines.join("\n");
  };

  const allFailureLinesFull = buildResultLines(
    failureResults,
    "fail",
    false
  );
  const full = assemble(false, allFailureLinesFull, 0, "all");
  if (full.length <= RECORDING_HEALTH_DIGEST_MAX_CHARS) return full;

  const allFailureLinesCompact = buildResultLines(
    failureResults,
    "fail",
    true
  );
  const compact = assemble(true, allFailureLinesCompact, 0, "all");
  if (compact.length <= RECORDING_HEALTH_DIGEST_MAX_CHARS) return compact;

  const compactSummaryOnly = assemble(
    true,
    allFailureLinesCompact,
    0,
    "summary-only"
  );
  if (compactSummaryOnly.length <= RECORDING_HEALTH_DIGEST_MAX_CHARS) {
    return compactSummaryOnly;
  }

  const keptFailureLines: string[] = [];
  for (let index = 0; index < allFailureLinesCompact.length; index += 1) {
    const candidate = [...keptFailureLines, allFailureLinesCompact[index]];
    const reportedOmitted = allFailureLinesCompact.length - candidate.length;
    if (
      assemble(true, candidate, reportedOmitted, "summary-only").length >
      RECORDING_HEALTH_DIGEST_MAX_CHARS
    ) {
      break;
    }
    keptFailureLines.push(allFailureLinesCompact[index]);
  }
  const compactBounded = assemble(
    true,
    keptFailureLines,
    allFailureLinesCompact.length - keptFailureLines.length,
    "summary-only"
  );
  if (compactBounded.length <= RECORDING_HEALTH_DIGEST_MAX_CHARS) {
    return compactBounded;
  }
  return `${compactBounded.slice(
    0,
    RECORDING_HEALTH_DIGEST_MAX_CHARS - 1
  )}…`;
}

export function buildRecordingHealthHardFailureMessage(input: {
  result: RecordingHealthDigestResult;
  deployment: { environment: string; host: string };
}): string {
  const { result } = input;
  const failures = result.checks.filter((check) => check.outcome === "fail");
  const lines = [
    "🚨 RECORDING HEALTH HARD FAILURE · ops-only",
    `sessionRef: ${sanitizeRecordingHealthText(result.sessionIdRef, 40)}`,
    `recordingKeyHash: ${sanitizeRecordingHealthText(
      result.recordingKeyHash,
      80
    )}`,
    result.checkedAt !== undefined
      ? `checkedAt: ${new Date(result.checkedAt).toISOString()}`
      : "checkedAt: unknown",
    `Failed checks (${failures.length}):`,
    ...failures.map(
      (check) =>
        `- ${sanitizeRecordingHealthCheckId(check.id)}: ${sanitizeRecordingHealthText(
          check.reason,
          180
        )}`
    ),
    `env: ${sanitizeRecordingHealthText(
      input.deployment.environment,
      80
    )} · ${sanitizeRecordingHealthText(input.deployment.host, 120)}`,
  ];
  const content = lines.join("\n");
  return content.length > RECORDING_HEALTH_DIGEST_MAX_CHARS
    ? `${content.slice(0, RECORDING_HEALTH_DIGEST_MAX_CHARS - 1)}…`
    : content;
}
