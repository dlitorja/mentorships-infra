/**
 * NeetoCal webhook guardrail classification (N2-A).
 *
 * Pure, local, fixture-testable. No network, Convex, vendor, or session-write
 * imports. Parses the Step 52/P0 wrapper shape:
 *
 *   { webhook: { source, method, id, sid, hosts?, metadata?, ... } }
 *
 * and evaluates deterministic quarantine reasons against existing-session
 * context supplied by the caller. Raw payload fragments, emails, host values,
 * link values, and free-form error strings are never returned in decisions,
 * ledger error summaries, or alerts.
 *
 * Vendor-confirmed webhook constraints (Sagar Anadkat, 2026-12-21): NeetoCal
 * retries for ~5 hours, delivery is unordered, and payloads have no event id.
 * This guardrail is ledger-only and never applies booking state from payload
 * order/age; a future booking mapper must fetch the latest vendor booking
 * state (GET /bookings/{sid}) instead of trusting webhook ordering or age.
 */

export const NEETOCAL_QUARANTINE_REASON_CODES = [
  "missing_correlation",
  "unknown_booking_sid",
  "ambiguous_correlation",
  "conflicting_booking_time",
  "unmapped_host",
  "unmapped_link",
  "unexpected_payment_event",
  "unrecognized_shape",
  "stale_or_out_of_order_event",
  "vendor_error",
  "internal_error",
] as const;

export type NeetoCalQuarantineReasonCode =
  (typeof NEETOCAL_QUARANTINE_REASON_CODES)[number];

export type NeetoCalWebhookMethod = "create" | "update" | "cancel";

export type ParsedNeetoCalWebhook = {
  recognizedShape: boolean;
  shapeFailureReason?: Extract<
    NeetoCalQuarantineReasonCode,
    "unrecognized_shape" | "unexpected_payment_event" | "vendor_error"
  >;
  method?: NeetoCalWebhookMethod;
  bookingSid?: string;
  hosts: string[];
  hasHostsField: boolean;
  linkSid?: string;
  rescheduleStartUtc?: number;
  rescheduleEndUtc?: number;
  invalidTimeRange: boolean;
};

export type GuardrailSession<SessionId extends string = string> = {
  id: SessionId;
  status: string;
  scheduledAt: number;
  deletedAt?: number | null;
};

export type GuardrailInstructor = {
  email?: string | null;
  neetoMeetingSid?: string | null;
  deletedAt?: number | null;
} | null;

export type NeetoCalGuardrailInput<SessionId extends string = string> = {
  parsed: ParsedNeetoCalWebhook;
  row: {
    type: string;
    bookingSid?: string;
    signatureValid?: boolean;
  };
  matchingSessions: GuardrailSession<SessionId>[];
  instructor: GuardrailInstructor;
  hasConflictingScheduledSession: boolean;
  /** True when a bounded candidate window was full and could hide a match/conflict. */
  correlationLookupUncertain?: boolean;
  now: number;
};

export type NeetoCalGuardrailDecision<SessionId extends string = string> =
  | {
      status: "processed";
      mappingSessionId: SessionId;
      mappedBy: "neetocal_webhook";
      mappedAt: number;
      quarantineReasonCode?: undefined;
      error?: undefined;
    }
  | {
      status: "quarantined";
      quarantineReasonCode: NeetoCalQuarantineReasonCode;
      error: string;
      mappingSessionId?: undefined;
      mappedBy?: undefined;
      mappedAt?: undefined;
    };

const SAFE_ERROR_SUMMARIES: Record<NeetoCalQuarantineReasonCode, string> = {
  missing_correlation: "Missing NeetoCal booking correlation",
  unknown_booking_sid: "Unknown NeetoCal booking SID",
  ambiguous_correlation: "Ambiguous NeetoCal booking correlation",
  conflicting_booking_time: "Conflicting NeetoCal booking time",
  unmapped_host: "Unmapped NeetoCal host",
  unmapped_link: "Unmapped NeetoCal link",
  unexpected_payment_event: "Unexpected NeetoCal payment event",
  unrecognized_shape: "Unrecognized NeetoCal webhook shape",
  stale_or_out_of_order_event: "Stale or out-of-order NeetoCal event",
  vendor_error: "Vendor reported a NeetoCal webhook error",
  internal_error: "Internal NeetoCal webhook processing error",
};

export function safeNeetoCalQuarantineSummary(
  reasonCode: NeetoCalQuarantineReasonCode
): string {
  return SAFE_ERROR_SUMMARIES[reasonCode];
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function parseHosts(value: unknown): {
  ok: boolean;
  hasHostsField: boolean;
  hosts: string[];
} {
  if (value === undefined || value === null) {
    return { ok: true, hasHostsField: false, hosts: [] };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return {
      ok: true,
      hasHostsField: true,
      hosts: trimmed ? [normalizeEmail(trimmed)] : [],
    };
  }
  if (!Array.isArray(value)) {
    return { ok: false, hasHostsField: true, hosts: [] };
  }
  if (value.length === 0) {
    return { ok: true, hasHostsField: true, hosts: [] };
  }

  const hosts: string[] = [];
  if (value.every((item) => typeof item === "string")) {
    for (const item of value) {
      const trimmed = item.trim();
      if (trimmed) hosts.push(normalizeEmail(trimmed));
    }
    return {
      ok: true,
      hasHostsField: true,
      hosts: Array.from(new Set(hosts)),
    };
  }

  for (const item of value) {
    const host = asRecord(item);
    if (!host) {
      return { ok: false, hasHostsField: true, hosts: [] };
    }
    const email = readNonEmptyString(host.email);
    if (!email) {
      return { ok: false, hasHostsField: true, hosts: [] };
    }
    if (host.name !== undefined && typeof host.name !== "string") {
      return { ok: false, hasHostsField: true, hosts: [] };
    }
    hosts.push(normalizeEmail(email));
  }
  return {
    ok: true,
    hasHostsField: true,
    hosts: Array.from(new Set(hosts)),
  };
}

function extractLinkSid(wrapper: JsonRecord): {
  ok: boolean;
  linkSid?: string;
} {
  const metadata = asRecord(wrapper.metadata);
  const candidates: unknown[] = [
    wrapper.link_sid,
    wrapper.linkSid,
    wrapper.link,
    metadata?.link_sid,
    metadata?.linkSid,
    metadata?.link,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== "string" || !candidate.trim()) {
      return { ok: false };
    }
    return { ok: true, linkSid: candidate.trim() };
  }
  return { ok: true };
}

function parseTimeValue(value: unknown): number | undefined | "invalid" {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : "invalid";
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : "invalid";
  }
  return "invalid";
}

function parseRescheduleTimes(wrapper: JsonRecord): {
  ok: boolean;
  startUtc?: number;
  endUtc?: number;
  invalidTimeRange: boolean;
} {
  const reschedule =
    wrapper.reschedule_details === undefined || wrapper.reschedule_details === null
      ? null
      : asRecord(wrapper.reschedule_details);
  if (
    wrapper.reschedule_details !== undefined &&
    wrapper.reschedule_details !== null &&
    !reschedule
  ) {
    return { ok: false, invalidTimeRange: false };
  }

  const startRaw =
    wrapper.start_time ??
    wrapper.new_start ??
    reschedule?.new_start ??
    reschedule?.newStart ??
    reschedule?.start_time ??
    reschedule?.start;
  const endRaw =
    wrapper.end_time ??
    wrapper.new_end ??
    reschedule?.new_end ??
    reschedule?.newEnd ??
    reschedule?.end_time ??
    reschedule?.end;

  if (startRaw === undefined && endRaw === undefined) {
    return { ok: true, invalidTimeRange: false };
  }
  if (startRaw === undefined || endRaw === undefined) {
    return { ok: false, invalidTimeRange: false };
  }
  const start = parseTimeValue(startRaw);
  const end = parseTimeValue(endRaw);
  if (start === "invalid" || end === "invalid" || start === undefined || end === undefined) {
    return { ok: false, invalidTimeRange: false };
  }
  return {
    ok: true,
    startUtc: start,
    endUtc: end,
    invalidTimeRange: end <= start,
  };
}

function hasPaymentSignal(
  methodLower: string,
  wrapper: JsonRecord,
  root: JsonRecord
): boolean {
  if (/(payment|refund|charge|payout)/.test(methodLower)) return true;
  const metadata = asRecord(wrapper.metadata);
  for (const record of [wrapper, metadata, root]) {
    if (!record) continue;
    for (const key of ["event_type", "event", "kind", "type"]) {
      const value = record[key];
      if (
        typeof value === "string" &&
        /(payment|refund|charge|payout)/.test(value.toLowerCase())
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasVendorErrorSignal(methodLower: string, wrapper: JsonRecord): boolean {
  if (methodLower === "error" || methodLower === "failed" || methodLower === "failure") {
    return true;
  }
  const error = wrapper.error;
  if (error === undefined || error === null || error === false) return false;
  if (typeof error === "string") return error.trim().length > 0;
  return typeof error === "object";
}

/**
 * Parse a Step 52-shaped wrapper. Never throws; malformed/unexpected shapes
 * return a recognized-shape failure instead of echoing vendor values.
 */
export function parseNeetoCalWebhookPayload(
  rawPayload: string
): ParsedNeetoCalWebhook {
  const failed = (
    reason: ParsedNeetoCalWebhook["shapeFailureReason"]
  ): ParsedNeetoCalWebhook => ({
    recognizedShape: false,
    shapeFailureReason: reason,
    hosts: [],
    hasHostsField: false,
    invalidTimeRange: false,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPayload);
  } catch {
    return failed("unrecognized_shape");
  }
  const root = asRecord(parsed);
  const wrapper = root ? asRecord(root.webhook) : null;
  if (!root || !wrapper) return failed("unrecognized_shape");

  if (wrapper.source !== "neetoCal") return failed("unrecognized_shape");

  const methodRaw = readNonEmptyString(wrapper.method);
  if (!methodRaw) return failed("unrecognized_shape");
  const methodLower = methodRaw.toLowerCase();

  if (hasPaymentSignal(methodLower, wrapper, root)) {
    return failed("unexpected_payment_event");
  }
  if (hasVendorErrorSignal(methodLower, wrapper)) {
    return failed("vendor_error");
  }
  if (!["create", "update", "cancel"].includes(methodLower)) {
    return failed("unrecognized_shape");
  }

  const bookingUuid = readNonEmptyString(wrapper.id);
  if (!bookingUuid) return failed("unrecognized_shape");

  if (wrapper.sid !== undefined && wrapper.sid !== null && typeof wrapper.sid !== "string") {
    return failed("unrecognized_shape");
  }
  const bookingSid = readNonEmptyString(wrapper.sid);

  const hostsResult = parseHosts(wrapper.hosts);
  if (!hostsResult.ok) return failed("unrecognized_shape");

  const linkResult = extractLinkSid(wrapper);
  if (!linkResult.ok) return failed("unrecognized_shape");

  const timesResult = parseRescheduleTimes(wrapper);
  if (!timesResult.ok) return failed("unrecognized_shape");

  return {
    recognizedShape: true,
    method: methodLower as NeetoCalWebhookMethod,
    ...(bookingSid ? { bookingSid } : {}),
    hosts: hostsResult.hosts,
    hasHostsField: hostsResult.hasHostsField,
    ...(linkResult.linkSid ? { linkSid: linkResult.linkSid } : {}),
    ...(timesResult.startUtc !== undefined ? { rescheduleStartUtc: timesResult.startUtc } : {}),
    ...(timesResult.endUtc !== undefined ? { rescheduleEndUtc: timesResult.endUtc } : {}),
    invalidTimeRange: timesResult.invalidTimeRange,
  };
}

function quarantine<SessionId extends string>(
  reasonCode: NeetoCalQuarantineReasonCode
): NeetoCalGuardrailDecision<SessionId> {
  return {
    status: "quarantined",
    quarantineReasonCode: reasonCode,
    error: safeNeetoCalQuarantineSummary(reasonCode),
  };
}

/**
 * Deterministic guardrail decision. A `processed` result maps to an existing
 * session only (no session/booking mutation is performed by this PR); every
 * other outcome quarantines with a stable sanitized reason code.
 */
export function evaluateNeetoCalWebhookGuardrail<SessionId extends string>(
  input: NeetoCalGuardrailInput<SessionId>
): NeetoCalGuardrailDecision<SessionId> {
  const { parsed, row, matchingSessions, instructor } = input;

  if (row.signatureValid === false) return quarantine("unrecognized_shape");
  if (parsed.shapeFailureReason) return quarantine(parsed.shapeFailureReason);
  if (!parsed.recognizedShape) return quarantine("unrecognized_shape");

  const method = parsed.method;
  if (!method) return quarantine("unrecognized_shape");

  // The wrapper SID is the only correlation key. Never fall back to a ledger
  // row fallback (for example a root booking_id) when the wrapper omitted sid.
  const bookingSid = (parsed.bookingSid ?? "").trim();
  if (!bookingSid) return quarantine("missing_correlation");

  if (input.correlationLookupUncertain) {
    return quarantine("ambiguous_correlation");
  }
  if (matchingSessions.length === 0) return quarantine("unknown_booking_sid");
  if (matchingSessions.length > 1) return quarantine("ambiguous_correlation");

  const session = matchingSessions[0];
  if (
    (method === "create" || method === "update") &&
    session.status !== "scheduled"
  ) {
    return quarantine("stale_or_out_of_order_event");
  }
  if (
    method === "cancel" &&
    (session.status === "completed" || session.status === "no_show")
  ) {
    return quarantine("stale_or_out_of_order_event");
  }
  if (
    method === "cancel" &&
    session.status !== "scheduled" &&
    session.status !== "canceled"
  ) {
    return quarantine("stale_or_out_of_order_event");
  }

  if (!instructor || instructor.deletedAt) {
    return quarantine("unmapped_host");
  }

  if (parsed.hasHostsField) {
    const instructorEmail = instructor.email
      ? normalizeEmail(instructor.email)
      : "";
    if (
      !instructorEmail ||
      parsed.hosts.length === 0 ||
      parsed.hosts.some((host) => host !== instructorEmail)
    ) {
      return quarantine("unmapped_host");
    }
  }

  if (parsed.linkSid) {
    const instructorMeetingSid = instructor.neetoMeetingSid?.trim();
    if (!instructorMeetingSid || parsed.linkSid !== instructorMeetingSid) {
      return quarantine("unmapped_link");
    }
  }

  if (parsed.invalidTimeRange || input.hasConflictingScheduledSession) {
    return quarantine("conflicting_booking_time");
  }

  return {
    status: "processed",
    mappingSessionId: session.id,
    mappedBy: "neetocal_webhook",
    mappedAt: input.now,
  };
}
