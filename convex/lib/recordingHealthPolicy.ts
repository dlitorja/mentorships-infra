/**
 * Pure policy helpers for Tech Queue #52 recording-health scheduling/rollout.
 *
 * This module deliberately has no Convex/server imports so it can be unit
 * tested and used by dry-run fixtures without touching a deployment.
 *
 * Approved rollout constraints encoded here:
 *   - 30-day backfill candidate window
 *   - max 2 concurrent checks, new recordings prioritized (planner lives in
 *     the Trigger task lib; these constants are mirrored there and asserted in
 *     tests)
 *   - safety caps: 20/sweep, 50/day, <=10 Discord hard-failure alerts/hour,
 *     <=30/day
 *   - sanitized results retained 180 days
 *   - 7 full days of digest-only shadow before any Discord hard-failure alert
 *   - warnings are digest-only; no Resend default for #52
 *   - ops-only; no hide/remove/student/instructor notifications
 */

export const RECORDING_HEALTH_DAY_MS = 24 * 60 * 60 * 1000;

export const RECORDING_HEALTH_BACKFILL_DAYS = 30;
export const RECORDING_HEALTH_BACKFILL_WINDOW_MS =
  RECORDING_HEALTH_BACKFILL_DAYS * RECORDING_HEALTH_DAY_MS;
export const RECORDING_HEALTH_NEW_PRIORITY_WINDOW_MS =
  RECORDING_HEALTH_DAY_MS;

export const RECORDING_HEALTH_RETENTION_DAYS = 180;
export const RECORDING_HEALTH_RETENTION_MS =
  RECORDING_HEALTH_RETENTION_DAYS * RECORDING_HEALTH_DAY_MS;

export const RECORDING_HEALTH_SHADOW_DAYS = 7;
export const RECORDING_HEALTH_SHADOW_MS =
  RECORDING_HEALTH_SHADOW_DAYS * RECORDING_HEALTH_DAY_MS;

export const RECORDING_HEALTH_MAX_CONCURRENT = 2;
export const RECORDING_HEALTH_MAX_PER_SWEEP = 20;
export const RECORDING_HEALTH_MAX_PER_DAY = 50;

export const RECORDING_HEALTH_ALERT_MAX_PER_HOUR = 10;
export const RECORDING_HEALTH_ALERT_MAX_PER_DAY = 30;
export const RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS =
  RECORDING_HEALTH_DAY_MS;
export const RECORDING_HEALTH_DIGEST_WINDOW_MS = RECORDING_HEALTH_DAY_MS;

/** Placeholder only; exact prod cron minute requires ops confirmation. */
export const RECORDING_HEALTH_DAILY_CATCHUP_UTC_PLACEHOLDER = "04:15";
export const RECORDING_HEALTH_DAILY_CATCHUP_CRON_PLACEHOLDER = "15 4 * * *";

export const RECORDING_HEALTH_SWEEP_IDEMPOTENCY_PREFIX = "recording-health:";

export const RECORDING_HEALTH_DIGEST_ENABLED_FLAG =
  "RECORDING_HEALTH_DIGEST_ENABLED";
export const RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG =
  "RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED";
export const RECORDING_HEALTH_DISCORD_WEBHOOK_ENV = "ALERT_WEBHOOK_URL";

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_TOKEN_PATTERN = /\b(?:sk_|pk_|key_|token_|secret_)[A-Za-z0-9_-]+/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const RECORDING_KEY_PATTERN = /recordings\/[^\s"'`<>]+/gi;

function replaceControlCharacters(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) out += " ";
    else out += value[index];
  }
  return out;
}

export type StoredHealthCheckOutcome = "pass" | "warn" | "fail";
export type StoredHealthStatus = "pass" | "warn" | "fail";

export type StoredRecordingHealthCheck = {
  id: string;
  outcome: StoredHealthCheckOutcome;
  reason: string;
};

/**
 * Defense-in-depth redaction for persisted/digest text. The runner reasons are
 * already bounded and do not include raw keys, but storage/digest must never
 * persist URLs, emails, recording keys, bearer tokens, or secret-like tokens.
 */
export function sanitizeRecordingHealthText(
  value: unknown,
  maxLength = 300
): string {
  let out = typeof value === "string" ? value : String(value ?? "");
  out = out
    .replace(URL_PATTERN, "[url]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]")
    .replace(EMAIL_PATTERN, "[email]")
    .replace(RECORDING_KEY_PATTERN, "[recording-key]");
  out = replaceControlCharacters(out)
    .replace(/\s+/g, " ")
    .trim();
  const limit = Number.isFinite(maxLength)
    ? Math.max(1, Math.trunc(maxLength))
    : 300;
  if (out.length > limit) {
    out = `${out.slice(0, Math.max(0, limit - 1))}…`;
  }
  return out;
}

export function sanitizeRecordingHealthCheckId(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (/^[A-Za-z0-9_]{1,64}$/.test(raw)) return raw;
  return "unknown";
}

export function isRecordingHealthSessionRef(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{16}$/.test(value);
}

export function isRecordingHealthKeyHash(value: unknown): value is string {
  return typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
}

/** Matches `recording-health:<YYYY-MM-DD>:sha256:<64 hex>`. */
export function isRecordingHealthIdempotencyKey(
  value: unknown
): value is string {
  return (
    typeof value === "string" &&
    /^recording-health:\d{4}-\d{2}-\d{2}:sha256:[a-f0-9]{64}$/.test(value)
  );
}

export function utcDayForRecordingHealth(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function startOfUtcDayForRecordingHealth(now: number): number {
  return Math.floor(now / RECORDING_HEALTH_DAY_MS) * RECORDING_HEALTH_DAY_MS;
}

export function isRecordingHealthShadowComplete(
  now: number,
  shadowStartedAt: number | null | undefined
): boolean {
  if (!Number.isFinite(now) || !Number.isFinite(shadowStartedAt)) return false;
  if (typeof shadowStartedAt !== "number" || shadowStartedAt <= 0) return false;
  if (now < shadowStartedAt) return false;
  return now - shadowStartedAt >= RECORDING_HEALTH_SHADOW_MS;
}

export type RecordingHealthDiscordGateReason =
  | "allowed"
  | "digest_disabled"
  | "hard_failures_disabled"
  | "shadow_not_started"
  | "shadow_incomplete";

export type RecordingHealthDiscordGate = {
  allowed: boolean;
  reason: RecordingHealthDiscordGateReason;
  digestEnabled: boolean;
  hardFailuresFlagEnabled: boolean;
  shadowComplete: boolean;
  shadowAgeMs: number | null;
};

/**
 * Hard-failure Discord delivery is fail-closed:
 *   1. digest must be enabled (warnings stay digest-only and the shadow is a
 *      digest-only observation window; disabling digest stops hard alerts),
 *   2. the separate hard-failure flag must be exact "true",
 *   3. shadowStartedAt must be persisted server-side (never caller-supplied),
 *   4. now - shadowStartedAt must be at least 7 full days.
 *
 * There is intentionally no skip/override flag.
 */
export function evaluateRecordingHealthDiscordHardFailureGate(input: {
  now: number;
  shadowStartedAt: number | null | undefined;
  env: Record<string, string | undefined>;
}): RecordingHealthDiscordGate {
  const digestEnabled =
    input.env[RECORDING_HEALTH_DIGEST_ENABLED_FLAG] === "true";
  const hardFailuresFlagEnabled =
    input.env[RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG] === "true";
  const hasStart =
    typeof input.shadowStartedAt === "number" &&
    Number.isFinite(input.shadowStartedAt) &&
    input.shadowStartedAt > 0;
  const shadowAgeMs = hasStart
    ? input.now - (input.shadowStartedAt as number)
    : null;
  const shadowComplete =
    hasStart && isRecordingHealthShadowComplete(input.now, input.shadowStartedAt);

  let reason: RecordingHealthDiscordGateReason;
  if (!digestEnabled) {
    reason = "digest_disabled";
  } else if (!hardFailuresFlagEnabled) {
    reason = "hard_failures_disabled";
  } else if (!hasStart) {
    reason = "shadow_not_started";
  } else if (!shadowComplete) {
    reason = "shadow_incomplete";
  } else {
    reason = "allowed";
  }

  return {
    allowed: reason === "allowed",
    reason,
    digestEnabled,
    hardFailuresFlagEnabled,
    shadowComplete,
    shadowAgeMs,
  };
}

export function resolveRecordingHealthWebhookUrl(
  env: Record<string, string | undefined>
): string | null {
  const raw = env[RECORDING_HEALTH_DISCORD_WEBHOOK_ENV];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}
