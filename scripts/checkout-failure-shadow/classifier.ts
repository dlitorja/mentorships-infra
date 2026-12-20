/**
 * Checkout failure classifier — shadow prototype (#53).
 *
 * Pure, deterministic, dry-run only. Accepts synthetic/redacted events, emits
 * privacy-minimized classifications and `checkout-failure-shadow-alert/v1`
 * envelopes. It performs no network I/O, no database writes, no sends and
 * never calls a payment or messaging provider.
 */
import { createHash } from "node:crypto";

export const CLASSIFIER_VERSION = "checkout-failure-shadow/2026-12-20.1";
export const ALERT_SCHEMA = "checkout-failure-shadow-alert/v1";
export const POLICY_VERSION = "checkout-failure-shadow-policy/2026-12-20.1";

export const FAILURE_CATEGORIES = [
  "card_decline",
  "insufficient_funds",
  "authentication_required",
  "expired_card",
  "invalid_card_details",
  "suspected_fraud",
  "processor_outage",
  "configuration_error",
  "webhook_failure",
  "duplicate_retry",
  "refund",
  "dispute",
  "abandoned_checkout",
  "unknown",
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];
export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type Priority = "p0" | "p1" | "p2" | "p3" | "p4";
export type RevenueRiskBucket = "none" | "low" | "medium" | "high" | "critical";
export type DeliveryMode = "dry_run";

const SEVERITY_ORDER: Severity[] = ["info", "low", "medium", "high", "critical"];

const CATEGORY_BASE_SEVERITY: Record<FailureCategory, Severity> = {
  card_decline: "low",
  insufficient_funds: "low",
  authentication_required: "low",
  expired_card: "low",
  invalid_card_details: "low",
  suspected_fraud: "high",
  processor_outage: "high",
  configuration_error: "high",
  webhook_failure: "high",
  duplicate_retry: "low",
  refund: "medium",
  dispute: "high",
  abandoned_checkout: "info",
  unknown: "medium",
};

/** Categories where one event is already an operator-review condition. */
const ALWAYS_REVIEW_CATEGORIES = new Set<FailureCategory>([
  "suspected_fraud",
  "processor_outage",
  "configuration_error",
  "webhook_failure",
  "refund",
  "dispute",
  "unknown",
]);

const CARD_DECLINE_CODES = new Set([
  "card_declined",
  "do_not_honor",
  "generic_decline",
  "decline",
  "issuer_declined",
  "transaction_not_allowed",
  "withdrawal_count_limit_exceeded",
  "instrument_declined",
  "call_issuer",
  "card_velocity_exceeded",
]);

const INSUFFICIENT_FUNDS_CODES = new Set([
  "insufficient_funds",
  "insufficient_funds_available",
]);

const AUTH_REQUIRED_CODES = new Set([
  "authentication_required",
  "authentication_failed",
  "payer_action_required",
  "3ds_required",
  "sca_required",
  "action_required",
  "complete_3ds",
]);

const EXPIRED_CARD_CODES = new Set(["expired_card", "card_expired"]);

const INVALID_CARD_DETAILS_CODES = new Set([
  "incorrect_cvc",
  "incorrect_number",
  "incorrect_zip",
  "invalid_expiry_month",
  "invalid_expiry_year",
  "invalid_card",
  "card_not_supported",
  "currency_not_supported",
  "invalid_pin",
]);

const SUSPECTED_FRAUD_CODES = new Set([
  "fraudulent",
  "stolen_card",
  "lost_card",
  "pickup_card",
  "restricted_card",
  "fraud_suspected",
  "risk_declined",
]);

const PROCESSOR_OUTAGE_CODES = new Set([
  "processing_error",
  "api_connection_error",
  "api_error",
  "gateway_timeout",
  "rate_limit_error",
  "internal_server_error",
  "service_unavailable",
  "temporarily_unavailable",
  "provider_unavailable",
  "timeout",
  "etimedout",
  "econnreset",
  "socket_hang_up",
  "network_error",
]);

const CONFIGURATION_ERROR_CODES = new Set([
  "invalid_client",
  "invalid_api_key",
  "invalid_credentials",
  "authentication_failure",
  "missing_metadata",
  "missing_livemode",
  "price_mismatch",
  "product_not_configured",
  "invalid_uri",
  "invalid_request",
  "account_restricted",
]);

const WEBHOOK_FAILURE_CODES = new Set([
  "webhook_signature_invalid",
  "signature_invalid",
  "webhook_verification_failed",
  "missing_webhook_secret",
]);

const DUPLICATE_RETRY_CODES = new Set([
  "duplicate_invoice_id",
  "order_already_captured",
  "duplicate_webhook",
  "duplicate_request",
]);

const FORBIDDEN_KEY =
  /^(pan|card_?number|credit_?card|card_?cvc|cvc|cvv|cvv2|security_?code|pin|password|secret|authorization|api_?key|access_?token|refresh_?token)$/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SAFE_SIGNAL_CODE_RE = /^[a-z0-9_.:-]{1,64}$/;
const SECRET_MATERIAL_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|rk)_(?:live|test)?_[A-Za-z0-9_-]{8,}\b/,
  /\bwhsec_[A-Za-z0-9_-]{8,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

const MAX_RAW_BYTES = 32_000;
const MAX_DEPTH = 8;
const MAX_AMOUNT_MAJOR = 1_000_000_000;

/** Currency exponents supported without an FX vendor call. */
const CURRENCY_EXPONENTS: Record<string, number> = {
  USD: 2,
  CAD: 2,
  EUR: 2,
  GBP: 2,
  AUD: 2,
  MXN: 2,
  JPY: 0,
  KRW: 0,
};

export class ShadowInputError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ShadowInputError";
    this.code = code;
  }
}

export type ShadowEventInput = unknown;

export type NormalizedShadowEvent = {
  dataClass: "synthetic" | "redacted";
  provider: "stripe" | "paypal";
  eventType: string;
  occurredAtMs: number;
  amountMajor: number;
  amountMinor: number;
  currency: string;
  currencyExponentKnown: boolean;
  orderKind: "one_time" | "subscription" | "unknown";
  attempt: number;
  itemCount: number;
  code: string | null;
  declineCode: string | null;
  issue: string | null;
  httpStatus: number | null;
  eventRef: string;
  orderRef: string | null;
  customerRef: string | null;
  cardRef: string | null;
  inputHash: string;
  droppedFields: string[];
};

export type RevenueAtRisk = {
  amountMinor: number;
  amountMajor: number;
  currency: string;
  bucket: RevenueRiskBucket;
  fxConverted: false;
  currencyExponentKnown: boolean;
  thresholdBasis: "major_units_no_fx";
};

export type Classification = {
  classifierVersion: string;
  category: FailureCategory;
  confidence: "high" | "medium" | "low";
  severity: Severity;
  priority: Priority;
  signalCode: string;
  explanation: string;
  revenueAtRisk: RevenueAtRisk;
  requiresHumanReview: boolean;
  humanReviewReasons: string[];
  routing: "ops_oncall" | "review_queue" | "digest";
  refs: {
    eventRef: string;
    orderRef: string | null;
    customerRef: string | null;
    cardRef: string | null;
  };
  provider: "stripe" | "paypal";
  eventType: string;
  occurredAt: string;
  attempt: number;
  itemCount: number;
  orderKind: "one_time" | "subscription" | "unknown";
  confidenceNotes: string[];
  inputHash: string;
  droppedFields: string[];
};

export type ShadowAlertEnvelope = {
  schema: typeof ALERT_SCHEMA;
  envelopeId: string;
  generatedFrom: "synthetic_or_redacted_batch";
  deliveryMode: DeliveryMode;
  liveSend: false;
  liveSends: 0;
  wroteAnything: false;
  dedupeKey: string;
  dedupeWindowMs: number;
  reopened: boolean;
  escalated: boolean;
  severity: Severity;
  priority: Priority;
  category: FailureCategory;
  routing: "ops_oncall" | "review_queue" | "digest";
  requiresHumanReview: boolean;
  humanReviewReasons: string[];
  summary: string;
  revenueAtRisk: RevenueAtRisk & {
    uniqueOrderCount: number;
    eventCount: number;
    basis: "sum_unique_orders_no_fx";
  };
  signals: {
    provider: "stripe" | "paypal";
    signalCode: string;
    eventType: string;
    eventCount: number;
    distinctCustomerCount: number;
    maxAttempt: number;
    firstOccurredAt: string;
    lastOccurredAt: string;
    burst: boolean;
  };
  refs: {
    groupRef: string;
    eventRefs: string[];
    orderRefs: string[];
    customerRefs: string[];
    cardRefs: string[];
  };
  privacy: {
    containsRawPii: false;
    hashedIdentifiers: true;
    rawCustomerFieldsIncluded: [];
    droppedFields: string[];
  };
  recommendedAction: "human_triage_only";
  allowedAutonomousActions: [];
  audit: {
    classifierVersion: string;
    policyVersion: string;
    deterministic: true;
    inputHashes: string[];
  };
};

export type RejectedEvent = {
  index: number;
  code: string;
  inputHash: string;
};

export type SuppressedEvent = {
  index: number;
  eventRef: string;
  reason: "duplicate_event" | "deduped_active_window";
  dedupeKey: string;
};

export type ShadowEvaluationResult = {
  envelopes: ShadowAlertEnvelope[];
  rejected: RejectedEvent[];
  suppressed: SuppressedEvent[];
  nextState: ShadowWindowState;
  stats: {
    inputEvents: number;
    classifiedEvents: number;
    alertEnvelopes: number;
    suppressedEvents: number;
    dedupedEvents: number;
    liveSends: 0;
    wroteAnything: false;
  };
};

export type ShadowGroupContribution = {
  occurredAtMs: number;
  classification: Classification;
};

export type ShadowGroupState = {
  dedupeKey: string;
  firstAtMs: number;
  lastAtMs: number;
  lastAlertAtMs: number;
  lastSeverity: Severity;
  alertCount: number;
  resolved: boolean;
  /** Member-key alias points at the burst group that suppressed it. */
  burstKey?: string;
  /** Bounded active-window contributions so chained batches keep burst counts. */
  contributions?: ShadowGroupContribution[];
};

export type ShadowWindowState = {
  seenEventRefs: string[];
  groups: Record<string, ShadowGroupState>;
};

export type ShadowPolicyOptions = {
  /** Default quiet window in UTC hours [start, end). Not DST-aware. */
  quietHoursUtc?: { startHour: number; endHour: number };
  /** Sliding window for root-cause/burst grouping. */
  burstWindowMs?: number;
  /** Suppression window before an unchanged group may reopen. */
  suppressWindowMs?: number;
  /** Number of processor_outage events from one provider to call a burst. */
  outageBurstThreshold?: number;
  /** Number of same-category failures across distinct customers for a burst. */
  declineBurstThreshold?: number;
  /** Amount (major units) at/above which a failure is high-value review. */
  highValueMajor?: number;
};

const DEFAULT_POLICY: Required<ShadowPolicyOptions> = {
  quietHoursUtc: { startHour: 5, endHour: 12 },
  burstWindowMs: 5 * 60 * 1000,
  suppressWindowMs: 30 * 60 * 1000,
  outageBurstThreshold: 3,
  declineBurstThreshold: 5,
  highValueMajor: 500,
};

/**
 * Explicit shadow defaults/assumptions. These are proposals for #53 policy
 * decisions (taxonomy, thresholds, quiet hours, FX, review ownership, retention)
 * and must be confirmed by Dee/ops before any live integration.
 */
export const SHADOW_POLICY_DEFAULTS = {
  classifierVersion: CLASSIFIER_VERSION,
  policyVersion: POLICY_VERSION,
  ...DEFAULT_POLICY,
  quietHoursUtc: { ...DEFAULT_POLICY.quietHoursUtc },
  fxConversion: false,
  autonomousActions: [],
  humanReviewOwner: "unassigned_policy_decision",
  retention: "no_persistence_in_shadow",
} as const;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function ref(namespace: string, value: string): string {
  return `${namespace}_${sha256(`${namespace}:${value}`).slice(0, 20)}`;
}

function severityRank(value: Severity): number {
  return SEVERITY_ORDER.indexOf(value);
}

function maxSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) >= severityRank(b) ? a : b;
}

function escalateSeverity(value: Severity, steps = 1): Severity {
  const idx = Math.min(SEVERITY_ORDER.length - 1, severityRank(value) + steps);
  return SEVERITY_ORDER[idx]!;
}

function priorityFor(severity: Severity): Priority {
  switch (severity) {
    case "critical":
      return "p0";
    case "high":
      return "p1";
    case "medium":
      return "p2";
    case "low":
      return "p3";
    default:
      return "p4";
  }
}

function truncatedString(value: unknown, max = 120): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function safeSignalCode(value: string | null): string {
  if (!value) return "unspecified";
  const lowered = value.toLowerCase().replace(/\s+/g, "_");
  if (!SAFE_SIGNAL_CODE_RE.test(lowered)) return "unrecognized_code";
  return lowered;
}

function findForbiddenKey(value: unknown, depth = 0): string | null {
  if (depth > MAX_DEPTH) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findForbiddenKey(entry, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEY.test(key)) return key;
      const found = findForbiddenKey(entry, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function luhn(value: string): boolean {
  const digits = value.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}

function findPaymentCredential(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === "string") {
    const segments = value.match(/\d[\d -]{11,22}\d/g) ?? [];
    return segments.some((segment) => luhn(segment));
  }
  if (Array.isArray(value)) {
    return value.some((entry) => findPaymentCredential(entry, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      findPaymentCredential(entry, depth + 1)
    );
  }
  return false;
}

function findSecretMaterial(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === "string") {
    return SECRET_MATERIAL_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some((entry) => findSecretMaterial(entry, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      findSecretMaterial(entry, depth + 1)
    );
  }
  return false;
}

function parseAmount(raw: unknown): number {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim().length > 0
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(value) || value < 0 || value > MAX_AMOUNT_MAJOR) {
    throw new ShadowInputError("invalid_amount");
  }
  return Math.round(value * 100) / 100;
}

export function revenueBucketFor(
  amountMajor: number,
  currency: string
): RevenueRiskBucket {
  // Conservative nominal thresholds; no FX conversion is performed.
  if (amountMajor <= 0) return "none";
  if (currency !== "USD") {
    // Non-USD amounts still bucket by major-unit magnitude for grouping, but
    // the classifier flags them for human review when high/critical.
  }
  if (amountMajor >= 500) return "critical";
  if (amountMajor >= 100) return "high";
  if (amountMajor >= 25) return "medium";
  return "low";
}

export function normalizeShadowEvent(raw: unknown): NormalizedShadowEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ShadowInputError("invalid_event_shape");
  }

  // Size guard first so an oversized payload is rejected without further work.
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch {
    throw new ShadowInputError("unserializable_event");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_RAW_BYTES) {
    throw new ShadowInputError("payload_too_large");
  }
  if (findForbiddenKey(raw) !== null) {
    throw new ShadowInputError("forbidden_payment_field");
  }
  if (findPaymentCredential(raw)) {
    throw new ShadowInputError("forbidden_payment_credential");
  }
  if (findSecretMaterial(raw)) {
    throw new ShadowInputError("forbidden_secret_material");
  }

  const record = raw as Record<string, unknown>;
  if (record.livemode === true || record.livemode === "true") {
    throw new ShadowInputError("live_data_forbidden");
  }
  const dataClass = record.dataClass;
  if (dataClass !== "synthetic" && dataClass !== "redacted") {
    throw new ShadowInputError("invalid_data_class");
  }
  if (
    record.rawPii === true ||
    record.containsRawPii === true ||
    record.raw_pii === true
  ) {
    throw new ShadowInputError("raw_pii_forbidden");
  }

  const provider = record.provider;
  if (provider !== "stripe" && provider !== "paypal") {
    throw new ShadowInputError("unsupported_provider");
  }

  const eventId = truncatedString(record.eventId, 200);
  if (!eventId) throw new ShadowInputError("missing_event_id");

  const eventTypeRaw = truncatedString(record.eventType, 120);
  if (!eventTypeRaw) throw new ShadowInputError("missing_event_type");
  const eventType = eventTypeRaw.toLowerCase();
  if (!/^[a-z0-9_.:-]{1,120}$/.test(eventType)) {
    throw new ShadowInputError("invalid_event_type");
  }

  const occurredRaw = truncatedString(record.occurredAt, 64);
  const occurredAtMs = occurredRaw ? Date.parse(occurredRaw) : NaN;
  if (!Number.isFinite(occurredAtMs)) {
    throw new ShadowInputError("invalid_occurred_at");
  }

  const amountRecord = record.amount;
  if (!amountRecord || typeof amountRecord !== "object" || Array.isArray(amountRecord)) {
    throw new ShadowInputError("missing_amount");
  }
  const amountObj = amountRecord as Record<string, unknown>;
  const amountMajor = parseAmount(amountObj.value);
  const currencyValue = amountObj.currency;
  if (typeof currencyValue !== "string") {
    throw new ShadowInputError("invalid_currency");
  }
  const currencyRaw = currencyValue.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currencyRaw)) {
    throw new ShadowInputError("invalid_currency");
  }
  const exponentKnown = Object.prototype.hasOwnProperty.call(
    CURRENCY_EXPONENTS,
    currencyRaw
  );
  const exponent = exponentKnown ? CURRENCY_EXPONENTS[currencyRaw]! : 2;
  const amountMinor = Math.round(amountMajor * 10 ** exponent);

  const orderKindRaw = record.orderKind;
  const orderKind =
    orderKindRaw === "one_time" || orderKindRaw === "subscription"
      ? orderKindRaw
      : "unknown";

  const attemptRaw = record.attempt;
  const attempt =
    typeof attemptRaw === "number" &&
    Number.isInteger(attemptRaw) &&
    attemptRaw >= 0 &&
    attemptRaw <= 1000
      ? attemptRaw
      : 1;

  const itemCountRaw = record.itemCount;
  const itemCount =
    typeof itemCountRaw === "number" &&
    Number.isInteger(itemCountRaw) &&
    itemCountRaw >= 0 &&
    itemCountRaw <= 1000
      ? itemCountRaw
      : 1;

  const failureObj =
    record.failure && typeof record.failure === "object" && !Array.isArray(record.failure)
      ? (record.failure as Record<string, unknown>)
      : {};
  const code = truncatedString(failureObj.code, 80)?.toLowerCase() ?? null;
  const declineCode = truncatedString(failureObj.declineCode, 80)?.toLowerCase() ?? null;
  const issue = truncatedString(failureObj.issue, 80)?.toLowerCase() ?? null;
  const httpStatusRaw = failureObj.httpStatus;
  const httpStatus =
    typeof httpStatusRaw === "number" &&
    Number.isInteger(httpStatusRaw) &&
    httpStatusRaw >= 100 &&
    httpStatusRaw <= 599
      ? httpStatusRaw
      : null;

  // Only opaque customer identifiers are hashed; email/name/last4 are dropped.
  const customerObj =
    record.customer && typeof record.customer === "object" && !Array.isArray(record.customer)
      ? (record.customer as Record<string, unknown>)
      : {};
  if (
    dataClass !== "synthetic" &&
    (customerObj.email !== undefined ||
      customerObj.name !== undefined ||
      customerObj.cardLast4 !== undefined)
  ) {
    throw new ShadowInputError("raw_pii_forbidden");
  }
  const customerIdentity =
    truncatedString(customerObj.id, 200) ??
    truncatedString(customerObj.email, 320)?.toLowerCase() ??
    truncatedString(customerObj.name, 200);
  const cardFingerprint = truncatedString(customerObj.cardFingerprint, 200);
  const customerRef = customerIdentity ? ref("cust", `${provider}:${customerIdentity}`) : null;
  const cardRef = cardFingerprint ? ref("card", `${provider}:${cardFingerprint}`) : null;

  const orderId = truncatedString(record.orderId, 200);
  const orderRef = orderId ? ref("ord", `${provider}:${orderId}`) : null;
  const eventRef = ref("evt", `${provider}:${eventId}`);

  const droppedFields: string[] = [];
  if (customerObj.email !== undefined) droppedFields.push("customer.email");
  if (customerObj.name !== undefined) droppedFields.push("customer.name");
  if (customerObj.cardLast4 !== undefined) droppedFields.push("customer.cardLast4");
  if (failureObj.message !== undefined) droppedFields.push("failure.message");
  if (record.metadata !== undefined) droppedFields.push("metadata");

  const minimizedForHash = {
    provider,
    eventId,
    eventType,
    occurredAtMs,
    amountMinor,
    currency: currencyRaw,
    orderKind,
    attempt,
    itemCount,
    code,
    declineCode,
    issue,
    httpStatus,
    orderRef,
    customerRef,
    cardRef,
  };

  return {
    dataClass,
    provider,
    eventType,
    occurredAtMs,
    amountMajor,
    amountMinor,
    currency: currencyRaw,
    currencyExponentKnown: exponentKnown,
    orderKind,
    attempt,
    itemCount,
    code,
    declineCode,
    issue,
    httpStatus,
    eventRef,
    orderRef,
    customerRef,
    cardRef,
    inputHash: sha256(JSON.stringify(minimizedForHash)),
    droppedFields: [...new Set(droppedFields)],
  };
}

function categoryForCode(code: string | null): FailureCategory | null {
  if (!code) return null;
  if (DUPLICATE_RETRY_CODES.has(code)) return "duplicate_retry";
  if (WEBHOOK_FAILURE_CODES.has(code)) return "webhook_failure";
  if (AUTH_REQUIRED_CODES.has(code)) return "authentication_required";
  if (INSUFFICIENT_FUNDS_CODES.has(code)) return "insufficient_funds";
  if (EXPIRED_CARD_CODES.has(code)) return "expired_card";
  if (INVALID_CARD_DETAILS_CODES.has(code)) return "invalid_card_details";
  if (SUSPECTED_FRAUD_CODES.has(code)) return "suspected_fraud";
  if (PROCESSOR_OUTAGE_CODES.has(code)) return "processor_outage";
  if (CONFIGURATION_ERROR_CODES.has(code)) return "configuration_error";
  if (CARD_DECLINE_CODES.has(code)) return "card_decline";
  return null;
}

type RawClassification = {
  category: FailureCategory;
  confidence: Classification["confidence"];
  signalCode: string;
  explanation: string;
  confidenceNotes: string[];
};

function classifyCategory(event: NormalizedShadowEvent): RawClassification {
  const eventType = event.eventType;

  // Event-type rules for lifecycle states that do not carry a decline code.
  if (eventType.includes("dispute") || eventType.includes("chargeback")) {
    return {
      category: "dispute",
      confidence: "high",
      signalCode: safeSignalCode(eventType),
      explanation: "Dispute/chargeback event type requires human review.",
      confidenceNotes: [],
    };
  }
  if (eventType.includes("refund")) {
    return {
      category: "refund",
      confidence: "high",
      signalCode: safeSignalCode(eventType),
      explanation: "Refund event type recorded for reconciliation review.",
      confidenceNotes: [],
    };
  }
  if (
    eventType === "checkout.session.expired" ||
    eventType === "checkout.order.voided" ||
    eventType === "checkout.order.cancelled" ||
    eventType === "payment.capture.denied_without_reason"
  ) {
    return {
      category: "abandoned_checkout",
      confidence: "high",
      signalCode: safeSignalCode(eventType),
      explanation: "Checkout ended without a payment failure signal.",
      confidenceNotes: [],
    };
  }
  if (
    eventType.includes("signature_invalid") ||
    eventType.includes("webhook_failure") ||
    eventType.includes("webhook.failed")
  ) {
    return {
      category: "webhook_failure",
      confidence: "high",
      signalCode: safeSignalCode(eventType),
      explanation: "Webhook verification/delivery failure indicates a configuration gap.",
      confidenceNotes: [],
    };
  }

  // Prefer the most actionable provider code: PayPal issue, then decline code,
  // then the generic provider code.
  for (const candidate of [event.issue, event.declineCode, event.code]) {
    const mapped = categoryForCode(candidate);
    if (mapped) {
      return {
        category: mapped,
        confidence: "high",
        signalCode: safeSignalCode(candidate),
        explanation: `Provider code '${safeSignalCode(candidate)}' maps deterministically to ${mapped}.`,
        confidenceNotes: [],
      };
    }
  }

  if (event.httpStatus !== null) {
    if (event.httpStatus >= 500 || event.httpStatus === 429) {
      return {
        category: "processor_outage",
        confidence: "medium",
        signalCode: safeSignalCode(`http_${event.httpStatus}`),
        explanation: `HTTP ${event.httpStatus} treated as a transient processor/network failure.`,
        confidenceNotes: ["category inferred from HTTP status"],
      };
    }
    if (event.httpStatus === 401 || event.httpStatus === 403) {
      return {
        category: "configuration_error",
        confidence: "medium",
        signalCode: safeSignalCode(`http_${event.httpStatus}`),
        explanation: `HTTP ${event.httpStatus} treated as a provider credential/configuration error.`,
        confidenceNotes: ["category inferred from HTTP status"],
      };
    }
  }

  const chosen =
    event.issue ?? event.declineCode ?? event.code ?? "unspecified";
  return {
    category: "unknown",
    confidence: "low",
    signalCode: safeSignalCode(chosen),
    explanation:
      "No allowlisted rule matched; low-confidence unknown routed to human review.",
    confidenceNotes: ["unmapped provider error"],
  };
}

function withinQuietHours(
  occurredAtMs: number,
  quiet: { startHour: number; endHour: number }
): boolean {
  const hour = new Date(occurredAtMs).getUTCHours();
  if (quiet.startHour === quiet.endHour) return false;
  if (quiet.startHour < quiet.endHour) {
    return hour >= quiet.startHour && hour < quiet.endHour;
  }
  return hour >= quiet.startHour || hour < quiet.endHour;
}

function routingFor(input: {
  severity: Severity;
  requiresHumanReview: boolean;
  occurredAtMs: number;
  quietHoursUtc: { startHour: number; endHour: number };
}): Classification["routing"] {
  let routing: Classification["routing"];
  if (input.severity === "critical" || input.severity === "high") {
    routing = "ops_oncall";
  } else if (input.requiresHumanReview) {
    routing = "review_queue";
  } else if (input.severity === "medium" || input.severity === "low") {
    routing = "review_queue";
  } else {
    routing = "digest";
  }
  if (
    routing !== "ops_oncall" &&
    severityRank(input.severity) < severityRank("high") &&
    withinQuietHours(input.occurredAtMs, input.quietHoursUtc)
  ) {
    routing = "digest";
  }
  return routing;
}

export function classifyEvent(
  raw: unknown,
  options: ShadowPolicyOptions = {}
): Classification {
  const policy = { ...DEFAULT_POLICY, ...options };
  const event = normalizeShadowEvent(raw);
  const result = classifyCategory(event);

  const bucket = revenueBucketFor(event.amountMajor, event.currency);
  let severity = CATEGORY_BASE_SEVERITY[result.category];

  // Revenue bucket floor: high-value failures are never below medium/high.
  if (bucket === "critical") severity = maxSeverity(severity, "high");
  else if (bucket === "high") severity = maxSeverity(severity, "medium");

  const reviewReasons: string[] = [];
  if (ALWAYS_REVIEW_CATEGORIES.has(result.category)) {
    reviewReasons.push(`category:${result.category}`);
  }
  if (bucket === "critical") reviewReasons.push("revenue_bucket:critical");
  if (event.amountMajor >= policy.highValueMajor) reviewReasons.push("high_value");
  if (event.attempt >= 2 && result.category !== "duplicate_retry" && result.category !== "abandoned_checkout") {
    severity = escalateSeverity(severity);
    reviewReasons.push("repeated_attempts");
  }
  if (result.confidence !== "high") reviewReasons.push(`confidence:${result.confidence}`);
  if (event.currency !== "USD" && (bucket === "high" || bucket === "critical")) {
    reviewReasons.push("non_usd_high_value_no_fx");
  }
  if (!event.currencyExponentKnown) reviewReasons.push("unknown_currency_exponent");

  // Severity alone triggers mandatory review for high/critical.
  const requiresHumanReview =
    reviewReasons.length > 0 || severityRank(severity) >= severityRank("high");

  const routing = routingFor({
    severity,
    requiresHumanReview,
    occurredAtMs: event.occurredAtMs,
    quietHoursUtc: policy.quietHoursUtc,
  });

  return {
    classifierVersion: CLASSIFIER_VERSION,
    category: result.category,
    confidence: result.confidence,
    severity,
    priority: priorityFor(severity),
    signalCode: result.signalCode,
    explanation: result.explanation,
    revenueAtRisk: {
      amountMinor: event.amountMinor,
      amountMajor: event.amountMajor,
      currency: event.currency,
      bucket,
      fxConverted: false,
      currencyExponentKnown: event.currencyExponentKnown,
      thresholdBasis: "major_units_no_fx",
    },
    requiresHumanReview,
    humanReviewReasons: [...new Set(reviewReasons)],
    routing,
    refs: {
      eventRef: event.eventRef,
      orderRef: event.orderRef,
      customerRef: event.customerRef,
      cardRef: event.cardRef,
    },
    provider: event.provider,
    eventType: event.eventType,
    occurredAt: new Date(event.occurredAtMs).toISOString(),
    attempt: event.attempt,
    itemCount: event.itemCount,
    orderKind: event.orderKind,
    confidenceNotes: result.confidenceNotes,
    inputHash: event.inputHash,
    droppedFields: event.droppedFields,
  };
}

function bucketForMs(ms: number, widthMs: number): number {
  return Math.floor(ms / widthMs);
}

function chooseGroupKey(
  classification: Classification,
  occurredAtMs: number,
  burstWindowMs: number
): { dedupeKey: string; bucketSpanMs: number } {
  const rootCategories = new Set<FailureCategory>([
    "processor_outage",
    "configuration_error",
    "webhook_failure",
  ]);

  if (rootCategories.has(classification.category)) {
    const bucket = bucketForMs(occurredAtMs, burstWindowMs);
    return {
      dedupeKey: `cf-shadow:v1:root:${classification.provider}:${classification.category}:${classification.signalCode}:${bucket}`,
      bucketSpanMs: burstWindowMs,
    };
  }

  if (classification.category === "duplicate_retry") {
    return {
      dedupeKey: `cf-shadow:v1:dupe:${classification.provider}:${classification.signalCode}:${classification.refs.orderRef ?? classification.refs.eventRef}`,
      bucketSpanMs: 24 * 60 * 60 * 1000,
    };
  }

  if (classification.refs.orderRef) {
    return {
      dedupeKey: `cf-shadow:v1:order:${classification.provider}:${classification.refs.orderRef}:${classification.category}`,
      bucketSpanMs: 24 * 60 * 60 * 1000,
    };
  }

  if (classification.refs.cardRef) {
    const day = bucketForMs(occurredAtMs, 24 * 60 * 60 * 1000);
    return {
      dedupeKey: `cf-shadow:v1:card:${classification.provider}:${classification.refs.cardRef}:${classification.category}:${day}`,
      bucketSpanMs: 24 * 60 * 60 * 1000,
    };
  }

  if (classification.refs.customerRef) {
    const day = bucketForMs(occurredAtMs, 24 * 60 * 60 * 1000);
    return {
      dedupeKey: `cf-shadow:v1:customer:${classification.provider}:${classification.refs.customerRef}:${classification.category}:${day}`,
      bucketSpanMs: 24 * 60 * 60 * 1000,
    };
  }

  return {
    dedupeKey: `cf-shadow:v1:event:${classification.provider}:${classification.refs.eventRef}`,
    bucketSpanMs: 24 * 60 * 60 * 1000,
  };
}

type ClassifiedEntry = {
  index: number;
  occurredAtMs: number;
  classification: Classification;
  groupKey: string;
  bucketSpanMs: number;
  originalGroupKey: string;
  originalBucketSpanMs: number;
};

type GroupAccumulator = {
  groupKey: string;
  bucketSpanMs: number;
  firstAtMs: number;
  lastAtMs: number;
  maxSeverity: Severity;
  reasons: Set<string>;
  categories: Map<FailureCategory, number>;
  providers: Map<string, number>;
  signalCodes: Map<string, number>;
  eventRefs: Map<string, string>;
  orderRefs: Map<string, { amountMinor: number; currency: string; amountMajor: number; bucket: RevenueRiskBucket }>;
  customerRefs: Set<string>;
  cardRefs: Set<string>;
  maxAttempt: number;
  eventCount: number;
  inputHashes: string[];
  droppedFields: Set<string>;
  currencies: Set<string>;
  contributions: ShadowGroupContribution[];
  memberGroupKeys: Set<string>;
};

const MAX_CONTRIBUTIONS_PER_GROUP = 200;
const DECLINE_BURST_CATEGORIES = new Set<FailureCategory>([
  "card_decline",
  "authentication_required",
  "insufficient_funds",
  "unknown",
]);

function createAccumulator(
  groupKey: string,
  bucketSpanMs: number
): GroupAccumulator {
  return {
    groupKey,
    bucketSpanMs,
    firstAtMs: Number.POSITIVE_INFINITY,
    lastAtMs: Number.NEGATIVE_INFINITY,
    maxSeverity: "info",
    reasons: new Set(),
    categories: new Map(),
    providers: new Map(),
    signalCodes: new Map(),
    eventRefs: new Map(),
    orderRefs: new Map(),
    customerRefs: new Set(),
    cardRefs: new Set(),
    maxAttempt: 0,
    eventCount: 0,
    inputHashes: [],
    droppedFields: new Set(),
    currencies: new Set(),
    contributions: [],
    memberGroupKeys: new Set(),
  };
}

function addContribution(
  acc: GroupAccumulator,
  contribution: ShadowGroupContribution
): void {
  const c = contribution.classification;
  acc.firstAtMs = Math.min(acc.firstAtMs, contribution.occurredAtMs);
  acc.lastAtMs = Math.max(acc.lastAtMs, contribution.occurredAtMs);
  acc.maxSeverity = maxSeverity(acc.maxSeverity, c.severity);
  c.humanReviewReasons.forEach((reason) => acc.reasons.add(reason));
  acc.categories.set(c.category, (acc.categories.get(c.category) ?? 0) + 1);
  acc.providers.set(c.provider, (acc.providers.get(c.provider) ?? 0) + 1);
  acc.signalCodes.set(c.signalCode, (acc.signalCodes.get(c.signalCode) ?? 0) + 1);
  acc.eventRefs.set(c.refs.eventRef, c.occurredAt);
  if (c.refs.orderRef && !acc.orderRefs.has(c.refs.orderRef)) {
    acc.orderRefs.set(c.refs.orderRef, {
      amountMinor: c.revenueAtRisk.amountMinor,
      amountMajor: c.revenueAtRisk.amountMajor,
      currency: c.revenueAtRisk.currency,
      bucket: c.revenueAtRisk.bucket,
    });
  }
  if (c.refs.customerRef) acc.customerRefs.add(c.refs.customerRef);
  if (c.refs.cardRef) acc.cardRefs.add(c.refs.cardRef);
  acc.maxAttempt = Math.max(acc.maxAttempt, c.attempt);
  acc.eventCount += 1;
  acc.inputHashes.push(c.inputHash);
  acc.currencies.add(c.revenueAtRisk.currency);
  c.droppedFields.forEach((field) => acc.droppedFields.add(field));
  acc.contributions.push(contribution);
}

function pruneContributions(
  contributions: ShadowGroupContribution[]
): ShadowGroupContribution[] {
  const sorted = [...contributions].sort((a, b) => {
    if (a.occurredAtMs !== b.occurredAtMs) {
      return a.occurredAtMs - b.occurredAtMs;
    }
    return a.classification.refs.eventRef.localeCompare(
      b.classification.refs.eventRef
    );
  });
  return sorted.slice(-MAX_CONTRIBUTIONS_PER_GROUP);
}

function burstDedupeKey(
  provider: "stripe" | "paypal",
  category: FailureCategory,
  bucket: number
): string {
  return `cf-shadow:v1:decline-burst:${provider}:${category}:${bucket}`;
}

function applyCrossCustomerBurstGrouping(
  classifications: ClassifiedEntry[],
  policy: Required<ShadowPolicyOptions>,
  groupsState: Record<string, ShadowGroupState>
): void {
  const clusters = new Map<
    string,
    {
      provider: "stripe" | "paypal";
      category: FailureCategory;
      bucket: number;
      entries: ClassifiedEntry[];
      customerRefs: Set<string>;
    }
  >();
  for (const entry of classifications) {
    const c = entry.classification;
    if (!DECLINE_BURST_CATEGORIES.has(c.category) || !c.refs.customerRef) {
      continue;
    }
    const bucket = bucketForMs(entry.occurredAtMs, policy.burstWindowMs);
    const burstKey = burstDedupeKey(c.provider, c.category, bucket);
    const existingBurst = groupsState[burstKey];
    const activeBurst =
      existingBurst !== undefined &&
      !existingBurst.resolved &&
      entry.occurredAtMs - existingBurst.lastAlertAtMs <
        policy.suppressWindowMs;
    if (activeBurst) {
      entry.groupKey = burstKey;
      entry.bucketSpanMs = policy.burstWindowMs;
      continue;
    }
    const key = `${c.provider}:${c.category}:${bucket}`;
    let cluster = clusters.get(key);
    if (!cluster) {
      cluster = {
        provider: c.provider,
        category: c.category,
        bucket,
        entries: [],
        customerRefs: new Set(),
      };
      clusters.set(key, cluster);
    }
    cluster.entries.push(entry);
    cluster.customerRefs.add(c.refs.customerRef);
  }
  for (const cluster of clusters.values()) {
    if (
      cluster.customerRefs.size >= policy.declineBurstThreshold &&
      cluster.entries.length >= policy.declineBurstThreshold
    ) {
      const burstKey = burstDedupeKey(
        cluster.provider,
        cluster.category,
        cluster.bucket
      );
      for (const entry of cluster.entries) {
        entry.groupKey = burstKey;
        entry.bucketSpanMs = policy.burstWindowMs;
      }
    }
  }
}

function formatSummary(
  category: FailureCategory,
  severity: Severity,
  eventCount: number,
  orderCount: number,
  revenue: { amountMajor: number; currency: string; bucket: RevenueRiskBucket },
  signalCode: string
): string {
  // Summary is built only from allowlisted enums/codes and sanitized numbers.
  return `${severity.toUpperCase()} ${category} (${signalCode}) — ${eventCount} event(s), ${orderCount} order(s), ${revenue.amountMajor.toFixed(2)} ${revenue.currency} at risk (${revenue.bucket})`;
}

function emptyState(): ShadowWindowState {
  return { seenEventRefs: [], groups: {} };
}

function isGroupResolved(
  group: ShadowGroupState | undefined,
  groupsState: Record<string, ShadowGroupState>
): boolean {
  if (!group) return false;
  if (group.resolved) return true;
  if (group.burstKey) {
    const burst = groupsState[group.burstKey];
    if (burst?.resolved) return true;
  }
  return false;
}

function syncBurstMemberAliases(
  acc: GroupAccumulator,
  groupsState: Record<string, ShadowGroupState>
): void {
  const source = groupsState[acc.groupKey];
  if (!source) return;
  for (const memberKey of acc.memberGroupKeys) {
    if (memberKey === acc.groupKey) continue;
    const existing = groupsState[memberKey];
    groupsState[memberKey] = {
      dedupeKey: memberKey,
      firstAtMs: existing?.firstAtMs ?? source.firstAtMs,
      lastAtMs: Math.max(existing?.lastAtMs ?? source.lastAtMs, source.lastAtMs),
      lastAlertAtMs: Math.max(
        existing?.lastAlertAtMs ?? source.lastAlertAtMs,
        source.lastAlertAtMs
      ),
      lastSeverity: source.lastSeverity,
      alertCount: Math.max(existing?.alertCount ?? 0, source.alertCount),
      resolved: false,
      burstKey: acc.groupKey,
      contributions: [],
    };
  }
}

export function runShadowWindow(
  inputs: unknown[],
  options: ShadowPolicyOptions & {
    priorState?: ShadowWindowState;
  } = {}
): ShadowEvaluationResult {
  const policy = { ...DEFAULT_POLICY, ...options };
  const prior = options.priorState ?? emptyState();
  const seenSet = new Set<string>(prior.seenEventRefs.slice(-5000));
  const groupsState: Record<string, ShadowGroupState> = { ...prior.groups };

  const rejected: RejectedEvent[] = [];
  const suppressed: SuppressedEvent[] = [];
  const classifications: ClassifiedEntry[] = [];

  inputs.forEach((input, index) => {
    try {
      const event = normalizeShadowEvent(input);
      const classification = classifyEvent(input, options);
      if (seenSet.has(event.eventRef)) {
        suppressed.push({
          index,
          eventRef: event.eventRef,
          reason: "duplicate_event",
          dedupeKey: `cf-shadow:v1:event:${event.provider}:${event.eventRef}`,
        });
        return;
      }
      seenSet.add(event.eventRef);
      const { dedupeKey, bucketSpanMs } = chooseGroupKey(
        classification,
        event.occurredAtMs,
        policy.burstWindowMs
      );
      classifications.push({
        index,
        occurredAtMs: event.occurredAtMs,
        classification,
        groupKey: dedupeKey,
        bucketSpanMs,
        originalGroupKey: dedupeKey,
        originalBucketSpanMs: bucketSpanMs,
      });
    } catch (error) {
      const code =
        error instanceof ShadowInputError ? error.code : "invalid_event";
      const safeHash = sha256(
        `${index}:${code}:${typeof input === "object" && input !== null ? Object.keys(input as object).sort().join(",") : typeof input}`
      );
      rejected.push({ index, code, inputHash: safeHash });
    }
  });

  // Deterministic order independent of caller input order.
  classifications.sort((a, b) => {
    if (a.occurredAtMs !== b.occurredAtMs) return a.occurredAtMs - b.occurredAtMs;
    return a.classification.refs.eventRef.localeCompare(
      b.classification.refs.eventRef
    );
  });

  // Aggregate cross-customer decline bursts across provider/category/time
  // independent of per-order/card/customer dedupe grouping.
  applyCrossCustomerBurstGrouping(classifications, policy, groupsState);

  const accumulators = new Map<string, GroupAccumulator>();
  for (const entry of classifications) {
    let acc = accumulators.get(entry.groupKey);
    if (!acc) {
      acc = createAccumulator(entry.groupKey, entry.bucketSpanMs);
      const priorGroup = groupsState[entry.groupKey];
      const priorContributions =
        priorGroup !== undefined &&
        !isGroupResolved(priorGroup, groupsState) &&
        entry.occurredAtMs - priorGroup.lastAlertAtMs <
          policy.suppressWindowMs
          ? priorGroup.contributions ?? []
          : [];
      for (const contribution of priorContributions) {
        addContribution(acc, contribution);
      }
      accumulators.set(entry.groupKey, acc);
    }
    acc.memberGroupKeys.add(entry.originalGroupKey);
    addContribution(acc, {
      occurredAtMs: entry.occurredAtMs,
      classification: entry.classification,
    });
  }

  const envelopes: ShadowAlertEnvelope[] = [];
  const sortedGroups = [...accumulators.values()].sort((a, b) =>
    a.groupKey.localeCompare(b.groupKey)
  );

  for (const acc of sortedGroups) {
    const categoryCounts = [...acc.categories.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });
    const category = categoryCounts[0]![0];
    const providerCounts = [...acc.providers.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });
    const provider = providerCounts[0]![0] as "stripe" | "paypal";
    const signalCounts = [...acc.signalCodes.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });
    const signalCode = signalCounts[0]![0];

    let severity = acc.maxSeverity;
    let burst = false;
    const withinBurstWindow =
      acc.lastAtMs - acc.firstAtMs <= policy.burstWindowMs;
    const isOutage = category === "processor_outage";
    const outageThreshold = policy.outageBurstThreshold;
    const declineThreshold = policy.declineBurstThreshold;
    if (isOutage && withinBurstWindow && acc.eventCount >= outageThreshold) {
      burst = true;
      severity = maxSeverity(severity, "critical");
      acc.reasons.add("provider_outage_burst");
    } else if (
      !isOutage &&
      (category === "card_decline" ||
        category === "authentication_required" ||
        category === "insufficient_funds" ||
        category === "unknown") &&
      withinBurstWindow &&
      acc.customerRefs.size >= declineThreshold &&
      acc.eventCount >= declineThreshold
    ) {
      burst = true;
      severity = maxSeverity(severity, "high");
      acc.reasons.add("cross_customer_decline_burst");
    }

    if (
      acc.eventCount >= 2 &&
      (category === "card_decline" ||
        category === "insufficient_funds" ||
        category === "authentication_required" ||
        category === "expired_card" ||
        category === "invalid_card_details")
    ) {
      severity = maxSeverity(severity, "medium");
      acc.reasons.add("recurring_failure_group");
    }

    // Unique-order revenue sum; if no orderRef, use the largest event amount.
    const uniqueOrders = [...acc.orderRefs.values()];
    let revenueMajor: number;
    let revenueMinor: number;
    let currency: string;
    let amountBucket: RevenueRiskBucket;
    const mixedCurrency = acc.currencies.size > 1;
    if (mixedCurrency) {
      // Never add different currencies; keep the largest single-event risk
      // and force review.
      acc.reasons.add("mixed_currency_group");
      const groupClassifications = acc.contributions.map(
        (contribution) => contribution.classification
      );
      const largest = groupClassifications.reduce((best, cur) =>
        cur.revenueAtRisk.amountMajor > best.revenueAtRisk.amountMajor
          ? cur
          : best
      );
      revenueMajor = largest.revenueAtRisk.amountMajor;
      revenueMinor = largest.revenueAtRisk.amountMinor;
      currency = largest.revenueAtRisk.currency;
      amountBucket = largest.revenueAtRisk.bucket;
    } else if (uniqueOrders.length > 0) {
      currency = uniqueOrders[0]!.currency;
      revenueMajor = uniqueOrders.reduce(
        (sum, order) => sum + order.amountMajor,
        0
      );
      revenueMinor = uniqueOrders.reduce(
        (sum, order) => sum + order.amountMinor,
        0
      );
      amountBucket = revenueBucketFor(revenueMajor, currency);
    } else {
      const groupCategoryClassifications = acc.contributions
        .map((contribution) => contribution.classification)
        .filter((classification) => classification.category === category);
      const representative = groupCategoryClassifications.reduce((best, cur) =>
        cur.revenueAtRisk.amountMajor > best.revenueAtRisk.amountMajor
          ? cur
          : best
      );
      revenueMajor = representative.revenueAtRisk.amountMajor;
      revenueMinor = representative.revenueAtRisk.amountMinor;
      currency = representative.revenueAtRisk.currency;
      amountBucket = representative.revenueAtRisk.bucket;
    }

    if (
      amountBucket === "critical" &&
      severityRank(severity) < severityRank("high")
    ) {
      severity = "high";
      acc.reasons.add("revenue_bucket:critical");
    }

    const requiresHumanReview =
      acc.reasons.size > 0 || severityRank(severity) >= severityRank("high");
    const priority = priorityFor(severity);
    const routing = routingFor({
      severity,
      requiresHumanReview,
      occurredAtMs: acc.lastAtMs,
      quietHoursUtc: policy.quietHoursUtc,
    });

    const dedupeKey = acc.groupKey;
    const existing = groupsState[dedupeKey];
    const existingResolved =
      existing !== undefined && isGroupResolved(existing, groupsState);
    const activeExisting = existingResolved ? undefined : existing;
    const priorAlertAt = activeExisting?.lastAlertAtMs ?? null;
    const withinSuppression =
      priorAlertAt !== null &&
      acc.lastAtMs - priorAlertAt < policy.suppressWindowMs;
    const escalated = activeExisting
      ? severityRank(severity) > severityRank(activeExisting.lastSeverity)
      : false;
    const nextContributions = pruneContributions(acc.contributions);

    if (
      withinSuppression &&
      !escalated &&
      severityRank(severity) <= severityRank(activeExisting!.lastSeverity)
    ) {
      groupsState[dedupeKey] = {
        dedupeKey,
        firstAtMs: activeExisting?.firstAtMs ?? acc.firstAtMs,
        lastAtMs: Math.max(
          activeExisting?.lastAtMs ?? acc.lastAtMs,
          acc.lastAtMs
        ),
        lastAlertAtMs: activeExisting!.lastAlertAtMs,
        lastSeverity: activeExisting!.lastSeverity,
        alertCount: activeExisting!.alertCount,
        resolved: false,
        contributions: nextContributions,
      };
      syncBurstMemberAliases(acc, groupsState);
      suppressed.push({
        index: -1,
        eventRef: acc.eventRefs.keys().next().value ?? acc.groupKey,
        reason: "deduped_active_window",
        dedupeKey,
      });
      continue;
    }

    const reopened =
      existing !== undefined && (withinSuppression ? escalated : true);
    const nowMs = acc.lastAtMs;
    const previousState = activeExisting;
    groupsState[dedupeKey] = {
      dedupeKey,
      firstAtMs: previousState?.firstAtMs ?? acc.firstAtMs,
      lastAtMs: nowMs,
      lastAlertAtMs: nowMs,
      lastSeverity: severity,
      alertCount: (previousState?.alertCount ?? 0) + 1,
      resolved: false,
      contributions: nextContributions,
    };
    syncBurstMemberAliases(acc, groupsState);

    const eventRefs = [...acc.eventRefs.keys()].sort();
    const orderRefs = [...acc.orderRefs.keys()].sort();
    const customerRefs = [...acc.customerRefs].sort();
    const cardRefs = [...acc.cardRefs].sort();
    const reasons = [...acc.reasons].sort();
    const inputHashes = [...acc.inputHashes].sort();
    const droppedFields = [...acc.droppedFields].sort();
    const sortedContributions = [...acc.contributions].sort((a, b) => {
      if (a.occurredAtMs !== b.occurredAtMs) {
        return a.occurredAtMs - b.occurredAtMs;
      }
      return a.classification.refs.eventRef.localeCompare(
        b.classification.refs.eventRef
      );
    });
    const eventType =
      sortedContributions[0]?.classification.eventType ?? "unknown";

    envelopes.push({
      schema: ALERT_SCHEMA,
      envelopeId: ref(
        "env",
        `${dedupeKey}:${acc.firstAtMs}:${severity}:${eventRefs.join(",")}`
      ),
      generatedFrom: "synthetic_or_redacted_batch",
      deliveryMode: "dry_run",
      liveSend: false,
      liveSends: 0,
      wroteAnything: false,
      dedupeKey,
      dedupeWindowMs: acc.bucketSpanMs,
      reopened,
      escalated,
      severity,
      priority,
      category,
      routing,
      requiresHumanReview,
      humanReviewReasons: reasons,
      summary: formatSummary(
        category,
        severity,
        acc.eventCount,
        Math.max(acc.orderRefs.size, acc.eventCount === 0 ? 0 : 1),
        { amountMajor: revenueMajor, currency, bucket: amountBucket },
        signalCode
      ),
      revenueAtRisk: {
        amountMinor: revenueMinor,
        amountMajor: revenueMajor,
        currency,
        bucket: amountBucket,
        fxConverted: false,
        currencyExponentKnown: Object.prototype.hasOwnProperty.call(
          CURRENCY_EXPONENTS,
          currency
        ),
        thresholdBasis: "major_units_no_fx",
        uniqueOrderCount: Math.max(acc.orderRefs.size, 0),
        eventCount: acc.eventCount,
        basis: "sum_unique_orders_no_fx",
      },
      signals: {
        provider,
        signalCode,
        eventType,
        eventCount: acc.eventCount,
        distinctCustomerCount: acc.customerRefs.size,
        maxAttempt: acc.maxAttempt,
        firstOccurredAt: new Date(acc.firstAtMs).toISOString(),
        lastOccurredAt: new Date(acc.lastAtMs).toISOString(),
        burst,
      },
      refs: {
        groupRef: ref("grp", dedupeKey),
        eventRefs,
        orderRefs,
        customerRefs,
        cardRefs,
      },
      privacy: {
        containsRawPii: false,
        hashedIdentifiers: true,
        rawCustomerFieldsIncluded: [],
        droppedFields,
      },
      recommendedAction: "human_triage_only",
      allowedAutonomousActions: [],
      audit: {
        classifierVersion: CLASSIFIER_VERSION,
        policyVersion: POLICY_VERSION,
        deterministic: true,
        inputHashes,
      },
    });
  }

  return {
    envelopes,
    rejected,
    suppressed,
    nextState: {
      seenEventRefs: [...seenSet].slice(-5000),
      groups: groupsState,
    },
    stats: {
      inputEvents: inputs.length,
      classifiedEvents: classifications.length,
      alertEnvelopes: envelopes.length,
      suppressedEvents: suppressed.length,
      dedupedEvents: suppressed.length,
      liveSends: 0,
      wroteAnything: false,
    },
  };
}

/**
 * Returns a minimal sanitized descriptor for tests/metrics without exposing
 * raw input strings. Deliberately not a general-purpose sanitizer.
 */
export function sanitizeForLog(value: string): string {
  return value.replace(EMAIL_RE, "[email]").slice(0, 300);
}
