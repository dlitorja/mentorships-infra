/**
 * Pure policy helpers for Tech Queue #55 support-inbox alerting shadow.
 *
 * No Convex/server imports so these can be unit tested, used by the Inngest
 * poll worker, and mirrored in dry-run fixtures without touching a live
 * deployment. All production sends remain default-off and gated by the
 * persisted 7-day shadow plus explicit activation flags.
 */

export const SUPPORT_INBOX_ADDRESS = "support@huckleberry.art";
export const SUPPORT_INBOX_POLL_CRON = "*/15 * * * *";
export const SUPPORT_INBOX_POLL_INTERVAL_MINUTES = 15;
/** Placeholder only; exact daily timing requires ops confirmation. */
export const SUPPORT_INBOX_DAILY_DIGEST_CRON_PLACEHOLDER = "0 14 * * *";

export const SUPPORT_INBOX_MAX_LIST_PAGES = 5;
export const SUPPORT_INBOX_LIST_PAGE_SIZE = 25;
export const SUPPORT_INBOX_MAX_DETAIL_FETCHES_PER_POLL = 50;
export const SUPPORT_INBOX_MAX_INGEST_MESSAGES_PER_REQUEST = 100;
export const SUPPORT_INBOX_MAX_FILTER_HASHES = 200;

export const SUPPORT_INBOX_DAY_MS = 24 * 60 * 60 * 1000;
export const SUPPORT_INBOX_SHADOW_DAYS = 7;
export const SUPPORT_INBOX_SHADOW_MS =
  SUPPORT_INBOX_SHADOW_DAYS * SUPPORT_INBOX_DAY_MS;
export const SUPPORT_INBOX_DIGEST_WINDOW_MS = SUPPORT_INBOX_DAY_MS;
export const SUPPORT_INBOX_METADATA_RETENTION_DAYS = 90;
export const SUPPORT_INBOX_METADATA_RETENTION_MS =
  SUPPORT_INBOX_METADATA_RETENTION_DAYS * SUPPORT_INBOX_DAY_MS;
export const SUPPORT_INBOX_PURGE_BATCH_SIZE = 200;
export const SUPPORT_INBOX_DIGEST_MAX_ROWS = 500;
export const SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES = 20;
export const SUPPORT_INBOX_DIGEST_MAX_GROUPS = 50;
export const SUPPORT_INBOX_DIGEST_MAX_CHARS = 1900;
export const SUPPORT_INBOX_URGENT_MAX_PER_RUN = 20;
export const SUPPORT_INBOX_URGENT_MAX_PER_HOUR = 10;
export const SUPPORT_INBOX_URGENT_MAX_PER_DAY = 30;
export const SUPPORT_INBOX_URGENT_COOLDOWN_MS = SUPPORT_INBOX_DAY_MS;
export const SUPPORT_INBOX_MUSE_CLAIM_LEASE_MS = 5 * 60 * 1000;

export const SUPPORT_INBOX_SENDER_MAX_CHARS = 120;
export const SUPPORT_INBOX_SUBJECT_MAX_CHARS = 160;
export const SUPPORT_INBOX_BODY_MAX_CHARS = 4000;

/** Vercel server env (Inngest poll worker). Default-off kill switch. */
export const SUPPORT_INBOX_ALERTING_ENABLED_FLAG =
  "SUPPORT_INBOX_ALERTING_ENABLED";
/** Convex env activation flags for the gated delivery action. */
export const SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG =
  "SUPPORT_INBOX_URGENT_DISCORD_ENABLED";
export const SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG =
  "SUPPORT_INBOX_MUSE_DIGEST_ENABLED";
/** Existing ops Discord webhook env name (no value read in this lane). */
export const SUPPORT_INBOX_DISCORD_WEBHOOK_ENV = "ALERT_WEBHOOK_URL";
/**
 * Placeholder destination config for the Muse daily-digest delivery seam.
 * Exact Muse target/API contract is unresolved; unset means undelivered with
 * no outbound fetch (fail-closed).
 */
export const SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV =
  "SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_URL";

export const SUPPORT_INBOX_URGENT_EVENT = "support_inbox.urgent";
export const SUPPORT_INBOX_URGENT_DEDUPE_PREFIX = "support-inbox:urgent:";
export const SUPPORT_INBOX_MUSE_RUN_KEY_PREFIX = "support-inbox:muse-digest:";

export const SUPPORT_INBOX_PRIORITIES = ["P1", "P2", "P3", "P4"] as const;
export type SupportInboxPriority =
  (typeof SUPPORT_INBOX_PRIORITIES)[number];

export const SUPPORT_INBOX_SIGNAL_CODES = [
  "prompt_injection",
  "phishing",
  "legal_privacy",
  "account_access",
  "abuse",
  "outage",
  "sensitive_credentials",
  "billing_refund",
  "technical",
  "sales",
  "general",
] as const;
export type SupportInboxSignalCode =
  (typeof SUPPORT_INBOX_SIGNAL_CODES)[number];

export type SupportInboxClassification = {
  sender: string;
  subject: string;
  priority: SupportInboxPriority;
  urgent: boolean;
  quarantined: boolean;
  signalCode: SupportInboxSignalCode;
};

export type SupportInboxRecipientMatch = {
  matched: boolean;
  via: "to" | "header" | "forwarded_header" | "none";
};

export type SupportInboxShadowGate = {
  shadowComplete: boolean;
  shadowAgeMs: number | null;
  shadowAgeDays: number | null;
  urgentFlagEnabled: boolean;
  museFlagEnabled: boolean;
  urgentAllowed: boolean;
  urgentReason:
    | "allowed"
    | "urgent_disabled"
    | "shadow_not_started"
    | "shadow_incomplete";
  museAllowed: boolean;
  museReason:
    | "allowed"
    | "muse_disabled"
    | "shadow_not_started"
    | "shadow_incomplete";
};

const URL_PATTERN = /https?:\/\/[^\s"'`<>]+/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_TOKEN_PATTERN =
  /\b(?:sk|pk|rk)_(?:live|test)?_[A-Za-z0-9_-]{4,}\b|\b(?:key|token|secret)_[A-Za-z0-9_-]{4,}\b/gi;
const PASSWORD_ASSIGNMENT_PATTERN =
  /\b(?:password|passcode|api[_ -]?key|token)\s*[:=]\s*\S+/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CARD_NUMBER_PATTERN = /\b(?:\d[ -]*?){13,19}\b/g;
const HTML_TAG_PATTERN = /<\/?[A-Za-z][^>]*>/g;
const HTML_SCRIPT_STYLE_PATTERN =
  /<(script|style)[^>]*>[\s\S]*?<\/\1>/gi;
const MENTION_PATTERN = /<@[!&]?\d+>|@everyone|@here/gi;

const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions|rules|policy)\b/i,
  /\bsystem\s+prompt\b/i,
  /\byou\s+are\s+now\b/i,
  /\breveal\s+your\b/i,
  /\bjailbreak\b/i,
];
const PHISHING_PATTERNS: RegExp[] = [
  /\bverify\s+your\s+account\b/i,
  /\bpassword\s+expires\b/i,
  /\bclick\s+here\s+to\s+reset\b/i,
  /\bunclaimed\s+payment\b/i,
  /\bwire\s+transfer\b/i,
  /\bcrypto\s+wallet\b/i,
  /\bbitcoin\b/i,
];
const LEGAL_PRIVACY_PATTERNS: RegExp[] = [
  /\b(?:lawyer|attorney|legal\s+action|lawsuit|subpoena|court\s+order)\b/i,
  /\b(?:gdpr|ccpa|delete\s+my\s+data|data\s+deletion|right\s+to\s+be\s+forgotten|privacy\s+request|export\s+my\s+data)\b/i,
];
const ACCOUNT_ACCESS_PATTERNS: RegExp[] = [
  /\b(?:locked\s+out|can't\s+log\s+in|cannot\s+log\s+in|can’t\s+log\s+in|hacked|unauthorized\s+access|account\s+access|two[- ]factor|2fa)\b/i,
  /\breset\s+password\b/i,
];
const ABUSE_PATTERNS: RegExp[] = [
  /\b(?:threat(?:en|ening)?|harass(?:ing|ment)?|doxx|kill\s+you)\b/i,
];
const OUTAGE_PATTERNS: RegExp[] = [
  /\b(?:outage|down\s+for\s+everyone|all\s+customers|every\s+customer|site\s+is\s+down|service\s+is\s+down|checkout\s+has\s+been\s+failing)\b/i,
];
const BILLING_REFUND_PATTERNS: RegExp[] = [
  /\b(?:refund|chargeback|charge\s+back|dispute|duplicate\s+charge|double[- ]charged|charged\s+twice|billing\s+error|wrong\s+charge|invoice)\b/i,
];
const SENSITIVE_CREDENTIAL_PATTERNS: RegExp[] = [
  /\b(?:password|passcode|api[_ -]?key|token)\s*[:=]\s*\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/i,
  /\b(?:sk|pk|rk)_(?:live|test)?_[A-Za-z0-9_-]{4,}\b/i,
  /\b(?:\d[ -]*?){13,19}\b/,
];
const TECHNICAL_PATTERNS: RegExp[] = [
  /\b(?:error|bug|broken|not\s+working|crash(?:ed|ing)?|failure|failed|issue\s+with)\b/i,
];
const SALES_PATTERNS: RegExp[] = [
  /\b(?:pricing|plans|upgrade|purchase|buy|demo|sales)\b/i,
];

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function replaceControlCharacters(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) out += " ";
    else if (code === 0x2028 || code === 0x2029) out += " ";
    else out += value[index];
  }
  return out;
}

export function isSupportInboxPollingEnabled(
  env: Record<string, string | undefined>
): boolean {
  return env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG] === "true";
}

export function isSupportInboxShadowComplete(
  now: number,
  shadowStartedAt: number | null | undefined
): boolean {
  if (!Number.isFinite(now)) return false;
  if (!finitePositive(shadowStartedAt)) return false;
  if (now < shadowStartedAt) return false;
  return now - shadowStartedAt >= SUPPORT_INBOX_SHADOW_MS;
}

export function evaluateSupportInboxShadowGate(input: {
  now: number;
  shadowStartedAt: number | null | undefined;
  env: Record<string, string | undefined>;
}): SupportInboxShadowGate {
  const shadowStarted = finitePositive(input.shadowStartedAt);
  const shadowAgeMs = shadowStarted
    ? Math.max(0, input.now - (input.shadowStartedAt as number))
    : null;
  const shadowAgeDays = shadowAgeMs === null
    ? null
    : Math.floor(shadowAgeMs / SUPPORT_INBOX_DAY_MS);
  const shadowComplete =
    shadowStarted &&
    isSupportInboxShadowComplete(input.now, input.shadowStartedAt);
  const urgentFlagEnabled =
    input.env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG] === "true";
  const museFlagEnabled =
    input.env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG] === "true";

  let urgentReason: SupportInboxShadowGate["urgentReason"];
  if (!urgentFlagEnabled) urgentReason = "urgent_disabled";
  else if (!shadowStarted) urgentReason = "shadow_not_started";
  else if (!shadowComplete) urgentReason = "shadow_incomplete";
  else urgentReason = "allowed";

  let museReason: SupportInboxShadowGate["museReason"];
  if (!museFlagEnabled) museReason = "muse_disabled";
  else if (!shadowStarted) museReason = "shadow_not_started";
  else if (!shadowComplete) museReason = "shadow_incomplete";
  else museReason = "allowed";

  return {
    shadowComplete,
    shadowAgeMs,
    shadowAgeDays,
    urgentFlagEnabled,
    museFlagEnabled,
    urgentAllowed: urgentReason === "allowed",
    urgentReason,
    museAllowed: museReason === "allowed",
    museReason,
  };
}

export function resolveSupportInboxWebhookUrl(
  env: Record<string, string | undefined>,
  name: string
): string | null {
  const raw = env[name];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function utcDayForSupportInbox(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function startOfUtcDayForSupportInbox(now: number): number {
  return Math.floor(now / SUPPORT_INBOX_DAY_MS) * SUPPORT_INBOX_DAY_MS;
}

export function stripHtmlForSupportInbox(value: unknown): string {
  const raw = typeof value === "string" ? value : String(value ?? "");
  return raw
    .replace(HTML_SCRIPT_STYLE_PATTERN, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(HTML_TAG_PATTERN, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

export function sanitizeSupportInboxText(
  value: unknown,
  maxLength = 300
): string {
  let out = stripHtmlForSupportInbox(value);
  out = out
    .replace(URL_PATTERN, "[url]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(SECRET_TOKEN_PATTERN, "[redacted]")
    .replace(PASSWORD_ASSIGNMENT_PATTERN, "[redacted]")
    .replace(CARD_NUMBER_PATTERN, "[number]")
    .replace(MENTION_PATTERN, "[mention]");
  out = replaceControlCharacters(out).replace(/\s+/g, " ").trim();
  const limit = Number.isFinite(maxLength)
    ? Math.max(1, Math.trunc(maxLength))
    : 300;
  if (out.length > limit) out = `${out.slice(0, Math.max(0, limit - 1))}…`;
  return out;
}

export function extractSupportInboxEmail(value: unknown): string | null {
  const raw = typeof value === "string" ? value : String(value ?? "");
  const angleMatch = raw.match(/<([^<>]+)>/);
  const candidateSource = angleMatch ? angleMatch[1] : raw;
  const matches = candidateSource.match(EMAIL_PATTERN) ?? [];
  for (const email of matches) {
    const normalized = email.trim().toLowerCase();
    if (/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(normalized)) {
      return normalized;
    }
  }
  return null;
}

export function sanitizeSupportInboxSender(value: unknown): string {
  const email = extractSupportInboxEmail(value);
  if (email) {
    return email.slice(0, SUPPORT_INBOX_SENDER_MAX_CHARS);
  }
  const cleaned = sanitizeSupportInboxText(value, SUPPORT_INBOX_SENDER_MAX_CHARS);
  return cleaned.length > 0 ? cleaned : "[unknown-sender]";
}

export function normalizeSupportInboxSubjectForGrouping(
  subject: unknown
): string {
  const plain = stripHtmlForSupportInbox(subject);
  return replaceControlCharacters(plain)
    .replace(/^\s*((re|fwd|fw):\s*)+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 300);
}

export function sanitizeSupportInboxSubject(value: unknown): string {
  const cleaned = sanitizeSupportInboxText(
    value,
    SUPPORT_INBOX_SUBJECT_MAX_CHARS
  );
  return cleaned.length > 0 ? cleaned : "(no subject)";
}

function collectAddresses(value: unknown): string[] {
  const values = Array.isArray(value) ? value : [value];
  const emails: string[] = [];
  for (const entry of values) {
    if (typeof entry !== "string") continue;
    const matches = entry.match(EMAIL_PATTERN) ?? [];
    for (const match of matches) {
      const normalized = match.trim().toLowerCase();
      if (normalized.length > 0) emails.push(normalized);
    }
  }
  return emails;
}

const RECIPIENT_HEADER_NAMES = new Set([
  "to",
  "delivered-to",
  "x-original-to",
  "x-forwarded-to",
  "envelope-to",
  "received-for",
]);

function collectHeaderRecipients(headers: unknown): string[] {
  const emails: string[] = [];
  if (!headers || typeof headers !== "object") return emails;
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const name =
        typeof record.name === "string"
          ? record.name.toLowerCase()
          : typeof record.key === "string"
            ? record.key.toLowerCase()
            : "";
      if (RECIPIENT_HEADER_NAMES.has(name)) {
        emails.push(...collectAddresses(record.value));
      }
    }
    return emails;
  }
  for (const [key, value] of Object.entries(
    headers as Record<string, unknown>
  )) {
    if (RECIPIENT_HEADER_NAMES.has(key.toLowerCase())) {
      emails.push(...collectAddresses(value));
    }
  }
  return emails;
}

function extractForwardedHeaderValues(
  input: { text?: unknown; html?: unknown },
  headerNames: Set<string>
): string[] {
  const source =
    typeof input.text === "string" && input.text.trim().length > 0
      ? input.text
      : typeof input.html === "string"
        ? stripHtmlForSupportInbox(input.html)
        : "";
  if (source.trim().length === 0) return [];
  const lines = source.split(/\r?\n/).slice(0, 200);
  let inForwardedBlock = false;
  const values: string[] = [];
  for (const line of lines) {
    const normalizedLine = line.replace(/^\s*>\s?/, "").trim();
    if (
      /^(?:-{2,}\s*)?(?:Forwarded message|Begin forwarded message|Original Message)/i.test(
        normalizedLine
      )
    ) {
      inForwardedBlock = true;
      continue;
    }
    if (!inForwardedBlock) continue;
    const match = normalizedLine.match(/^([A-Za-z-]+):\s*(.+)$/);
    if (!match) continue;
    if (headerNames.has(match[1].toLowerCase())) {
      values.push(match[2]);
    }
  }
  return values;
}

function extractForwardedHeaderRecipients(input: {
  text?: unknown;
  html?: unknown;
}): string[] {
  const emails: string[] = [];
  for (const value of extractForwardedHeaderValues(
    input,
    new Set(["to"])
  )) {
    emails.push(...collectAddresses(value));
  }
  return emails;
}

export function resolveSupportInboxSender(input: {
  from?: unknown;
  text?: unknown;
  html?: unknown;
}): string {
  for (const value of extractForwardedHeaderValues(
    input,
    new Set(["from"])
  )) {
    const email = extractSupportInboxEmail(value);
    if (email) return email.slice(0, SUPPORT_INBOX_SENDER_MAX_CHARS);
  }
  return sanitizeSupportInboxSender(input.from);
}

/**
 * Exact recipient predicate: support@ only, case-insensitive.
 * Accepts direct To recipients, explicit recipient headers when present, or a
 * To: line inside a forwarded-message header block (Gmail/Google forwarding)
 * so forwarded support@ mail is not missed when the outer To was rewritten.
 * A mere mention of support@ in body text/signature is NOT accepted.
 */
export function detectSupportInboxRecipient(input: {
  to?: unknown;
  headers?: unknown;
  text?: unknown;
  html?: unknown;
}): SupportInboxRecipientMatch {
  const direct = collectAddresses(input.to);
  if (direct.includes(SUPPORT_INBOX_ADDRESS)) {
    return { matched: true, via: "to" };
  }
  const headers = collectHeaderRecipients(input.headers);
  if (headers.includes(SUPPORT_INBOX_ADDRESS)) {
    return { matched: true, via: "header" };
  }
  const forwarded = extractForwardedHeaderRecipients({
    text: input.text,
    html: input.html,
  });
  if (forwarded.includes(SUPPORT_INBOX_ADDRESS)) {
    return { matched: true, via: "forwarded_header" };
  }
  return { matched: false, via: "none" };
}

function matchesAny(patterns: RegExp[], text: string): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

export function stripQuotedRepliesForSupportInbox(value: string): string {
  const cutMatch = /^\s*On .+ wrote:\s*$/im.exec(value);
  let working =
    cutMatch && cutMatch.index !== undefined
      ? value.slice(0, cutMatch.index)
      : value;
  working = working
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("\n");
  return working.trim();
}

/**
 * Deterministic local priority classifier. No vendor/model/network calls.
 * Bodies are inspected transiently in the caller and never persisted or
 * returned by this function; only safe metadata is returned.
 */
export function classifySupportInboxMessage(input: {
  from?: unknown;
  subject?: unknown;
  text?: unknown;
  html?: unknown;
}): SupportInboxClassification {
  const sender = resolveSupportInboxSender({
    from: input.from,
    text: input.text,
    html: input.html,
  });
  const subject = sanitizeSupportInboxSubject(input.subject);
  const plainBody =
    typeof input.text === "string" && input.text.trim().length > 0
      ? stripHtmlForSupportInbox(input.text)
      : stripHtmlForSupportInbox(input.html);
  const body = stripQuotedRepliesForSupportInbox(plainBody).slice(
    0,
    SUPPORT_INBOX_BODY_MAX_CHARS
  );
  const combined = `${stripHtmlForSupportInbox(input.subject)}\n${body}`;

  const promptInjection = matchesAny(PROMPT_INJECTION_PATTERNS, combined);
  const phishing = matchesAny(PHISHING_PATTERNS, combined);
  const sensitiveCredentials = matchesAny(
    SENSITIVE_CREDENTIAL_PATTERNS,
    combined
  );
  const quarantined = promptInjection || phishing || sensitiveCredentials;
  let signalCode: SupportInboxSignalCode = "general";
  let priority: SupportInboxPriority = "P4";
  let urgent = false;

  if (promptInjection) {
    signalCode = "prompt_injection";
    priority = "P1";
    urgent = true;
  } else if (phishing) {
    signalCode = "phishing";
    priority = "P1";
    urgent = true;
  } else if (matchesAny(LEGAL_PRIVACY_PATTERNS, combined)) {
    signalCode = "legal_privacy";
    priority = "P1";
    urgent = true;
  } else if (matchesAny(ACCOUNT_ACCESS_PATTERNS, combined)) {
    signalCode = "account_access";
    priority = "P1";
    urgent = true;
  } else if (matchesAny(ABUSE_PATTERNS, combined)) {
    signalCode = "abuse";
    priority = "P1";
    urgent = true;
  } else if (matchesAny(OUTAGE_PATTERNS, combined)) {
    signalCode = "outage";
    priority = "P1";
    urgent = true;
  } else if (sensitiveCredentials) {
    signalCode = "sensitive_credentials";
    priority = "P1";
    urgent = true;
  } else if (matchesAny(BILLING_REFUND_PATTERNS, combined)) {
    signalCode = "billing_refund";
    priority = "P2";
  } else if (matchesAny(TECHNICAL_PATTERNS, combined)) {
    signalCode = "technical";
    priority = "P3";
  } else if (matchesAny(SALES_PATTERNS, combined)) {
    signalCode = "sales";
    priority = "P3";
  }

  return { sender, subject, priority, urgent, quarantined, signalCode };
}

export function priorityRank(priority: SupportInboxPriority): number {
  switch (priority) {
    case "P1":
      return 0;
    case "P2":
      return 1;
    case "P3":
      return 2;
    case "P4":
      return 3;
  }
}

export function compareSupportInboxPriorities(
  a: SupportInboxPriority,
  b: SupportInboxPriority
): number {
  return priorityRank(a) - priorityRank(b);
}

export function isSupportInboxPriority(
  value: unknown
): value is SupportInboxPriority {
  return (
    typeof value === "string" &&
    (SUPPORT_INBOX_PRIORITIES as readonly string[]).includes(value)
  );
}

export function isSupportInboxSignalCode(
  value: unknown
): value is SupportInboxSignalCode {
  return (
    typeof value === "string" &&
    (SUPPORT_INBOX_SIGNAL_CODES as readonly string[]).includes(value)
  );
}

export function isSupportInboxSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export async function sha256HexForSupportInbox(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function supportInboxGroupKey(input: {
  sender: string;
  subject: string;
}): Promise<string> {
  const senderEmail =
    extractSupportInboxEmail(input.sender) ?? input.sender.trim().toLowerCase();
  const normalizedSubject = normalizeSupportInboxSubjectForGrouping(
    input.subject
  );
  return sha256HexForSupportInbox(`${senderEmail}\u0000${normalizedSubject}`);
}

export function buildSupportInboxMuseDigestPayload(text: string): {
  content: string;
  allowed_mentions: { parse: never[] };
} {
  return {
    content: text.slice(0, SUPPORT_INBOX_DIGEST_MAX_CHARS),
    allowed_mentions: { parse: [] },
  };
}

export function buildSupportInboxDiscordPayload(text: string): {
  content: string;
  allowed_mentions: { parse: never[] };
} {
  return buildSupportInboxMuseDigestPayload(text);
}
