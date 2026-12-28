/**
 * Pure, runtime-neutral log redaction for buyer/student PII.
 *
 * Policy (approved 2026-12-28): omit raw studentEmail/buyerEmail/memberEmail/
 * email and email-bearing purchaseId from logs, alerts, Axiom, and Worker
 * console output. No hashing or HMAC. Business payloads, API responses, and
 * database records are not modified here.
 *
 * Keep this module mirrored in:
 * - apps/platform/lib/log-redaction.ts
 * - apps/marketing/lib/log-redaction.ts
 * - apps/edge-functions/src/lib/log-redaction.ts
 */

export const REDACTED_EMAIL = "[email]";
export const TRUNCATED_VALUE = "[truncated]";
export const MAX_LOG_STRING_LENGTH = 2000;
export const MAX_LOG_DEPTH = 6;
export const MAX_LOG_ARRAY_ITEMS = 50;

/** Existing safe pattern used by ops-alerts for scrubbing mailbox addresses. */
export const EMAIL_IN_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Secret keys keep substring matching for defense in depth; buyer PII keys are
// matched exactly so benign operational keys such as emailSent/emailDomain stay.
const SENSITIVE_LOG_KEY =
  /(token|secret|password|authorization|cookie|api[-_]?key|credential)/i;
const BUYER_PII_LOG_KEY =
  /^(?:studentEmail|buyerEmail|memberEmail|email|purchase[-_]?id)$/i;

export type RedactedLogValue =
  | null
  | boolean
  | number
  | string
  | RedactedLogValue[]
  | { [key: string]: RedactedLogValue };

export function isDroppedLogKey(key: string): boolean {
  return SENSITIVE_LOG_KEY.test(key) || BUYER_PII_LOG_KEY.test(key);
}

export function redactLogString(
  value: string,
  maxLength = MAX_LOG_STRING_LENGTH
): string {
  const scrubbed = value.replace(EMAIL_IN_TEXT, REDACTED_EMAIL);
  return scrubbed.length > maxLength
    ? `${scrubbed.slice(0, maxLength)}…(truncated)`
    : scrubbed;
}

export function sanitizeLogValue(
  value: unknown,
  depth = 0
): RedactedLogValue {
  if (value === null) return null;
  if (typeof value === "string") return redactLogString(value);
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : String(value);
  }
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (
    typeof value === "undefined" ||
    typeof value === "function" ||
    typeof value === "symbol"
  ) {
    return String(value);
  }
  if (depth >= MAX_LOG_DEPTH) return TRUNCATED_VALUE;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_LOG_ARRAY_ITEMS)
      .map((entry) => sanitizeLogValue(entry, depth + 1));
  }
  if (value instanceof Error) {
    const out: { [key: string]: RedactedLogValue } = {
      name: redactLogString(value.name),
      message: redactLogString(value.message),
    };
    if (typeof value.stack === "string") {
      out.stack = redactLogString(value.stack, 4000);
    }
    for (const [key, entry] of Object.entries(
      value as unknown as Record<string, unknown>
    )) {
      if (key === "name" || key === "message" || key === "stack") continue;
      if (isDroppedLogKey(key)) continue;
      out[key] = sanitizeLogValue(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: { [key: string]: RedactedLogValue } = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>
    )) {
      if (isDroppedLogKey(key)) continue;
      out[key] = sanitizeLogValue(entry, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function sanitizeLogContext(
  context: unknown
): Record<string, RedactedLogValue> {
  const sanitized = sanitizeLogValue(context);
  if (
    sanitized !== null &&
    typeof sanitized === "object" &&
    !Array.isArray(sanitized)
  ) {
    return sanitized;
  }
  return { rawContext: sanitized };
}
