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

function formatCheckSummary(
  checks: StoredRecordingHealthCheck[],
  outcome: StoredHealthCheckOutcome,
  maxReasonChars: number
): string {
  return checks
    .filter((check) => check.outcome === outcome)
    .map(
      (check) =>
        `${sanitizeRecordingHealthCheckId(check.id)}: ${sanitizeRecordingHealthText(
          check.reason,
          maxReasonChars
        )}`
    )
    .join("; ");
}

/**
 * Ops-only digest. Includes both warnings (digest-only) and hard failures
 * (including the known Step74 silent-audio candidate when checked) so nothing
 * is hidden/suppressed during the 7-day digest-only shadow or afterward.
 * During the shadow, hard failures are explicitly labeled as held from Discord.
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
      }); Discord hard failures held`;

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

  const failureLines: string[] = [];
  const warnLines: string[] = [];
  for (const result of input.results) {
    if (result.status === "fail") {
      const failureSummary = formatCheckSummary(result.checks, "fail", 160);
      failureLines.push(
        `- ${sanitizeRecordingHealthText(
          result.sessionIdRef,
          40
        )} ${sanitizeRecordingHealthText(
          result.recordingKeyHash,
          80
        )} · ${failureSummary || "failed"}${
          input.shadowComplete ? "" : " [held from Discord during shadow]"
        }`
      );
    } else if (result.status === "warn") {
      const warnSummary = formatCheckSummary(result.checks, "warn", 160);
      warnLines.push(
        `- ${sanitizeRecordingHealthText(
          result.sessionIdRef,
          40
        )} ${sanitizeRecordingHealthText(
          result.recordingKeyHash,
          80
        )} · ${warnSummary || "warn"} [digest-only]`
      );
    }
  }

  const hardFailureHeader =
    counts.fail > 0
      ? `Hard failures (${counts.fail}):`
      : "Hard failures (0): none";
  const warningHeader =
    counts.warn > 0
      ? `Warnings (digest-only) (${counts.warn}):`
      : "Warnings (digest-only) (0): none";

  const compose = (bodyLines: string[], omitted: number): string => {
    const lines = [...headerLines, ...bodyLines];
    if (omitted > 0) lines.push(`- +${omitted} more result(s)`);
    lines.push(...footerLines);
    return lines.join("\n");
  };

  const bodyLines: string[] = [hardFailureHeader];
  if (failureLines.length === 0) bodyLines.push("- none");
  let omitted = 0;
  for (const line of failureLines) {
    const candidate = [...bodyLines, line];
    if (compose(candidate, omitted).length > RECORDING_HEALTH_DIGEST_MAX_CHARS) {
      omitted += 1;
      continue;
    }
    bodyLines.push(line);
  }
  bodyLines.push(warningHeader);
  if (warnLines.length === 0) bodyLines.push("- none");
  for (const line of warnLines) {
    const candidate = [...bodyLines, line];
    if (compose(candidate, omitted).length > RECORDING_HEALTH_DIGEST_MAX_CHARS) {
      omitted += 1;
      continue;
    }
    bodyLines.push(line);
  }

  let content = compose(bodyLines, omitted);
  if (content.length > RECORDING_HEALTH_DIGEST_MAX_CHARS) {
    content = `${content.slice(0, RECORDING_HEALTH_DIGEST_MAX_CHARS - 1)}…`;
  }
  return content;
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
