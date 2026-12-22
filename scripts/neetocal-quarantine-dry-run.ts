/**
 * Step 80 / N2-A NeetoCal quarantine guardrail dry-run.
 *
 * Pure synthetic fixtures against the shared parser/evaluator. No network,
 * Convex, vendor, webhook, filesystem write, or live data access.
 *
 * Run: pnpm neetocal:quarantine:dry-run
 */

import {
  NEETOCAL_QUARANTINE_REASON_CODES,
  evaluateNeetoCalWebhookGuardrail,
  parseNeetoCalWebhookPayload,
  safeNeetoCalQuarantineSummary,
  type GuardrailInstructor,
  type GuardrailSession,
  type NeetoCalQuarantineReasonCode,
} from "../convex/lib/neetocalWebhook";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const START = T0 + 4 * HOUR;

const INSTRUCTOR: GuardrailInstructor = {
  email: "instructor@example.test",
  neetoMeetingSid: "link_dryrun_1",
};

const MATCHING_SESSION: GuardrailSession = {
  id: "sess_existing_dryrun",
  status: "scheduled",
  scheduledAt: START,
};

type Fixture = {
  id: string;
  group: string;
  description: string;
  rawPayload?: string;
  options?: {
    matchingSessions?: GuardrailSession[];
    instructor?: GuardrailInstructor;
    hasConflictingScheduledSession?: boolean;
    correlationLookupUncertain?: boolean;
    rowType?: string;
    rowBookingSid?: string;
    signatureValid?: boolean;
  };
  /** Set for simulated failure path (not emitted by pure evaluator). */
  failureReasonCode?: NeetoCalQuarantineReasonCode;
  expected:
    | { status: "processed"; mappingSessionId: string }
    | { status: "quarantined"; quarantineReasonCode: NeetoCalQuarantineReasonCode }
    | { status: "failed"; quarantineReasonCode: "internal_error" };
};

function wrapperPayload(overrides: Record<string, unknown> = {}): string {
  const webhook: Record<string, unknown> = {
    source: "neetoCal",
    method: "create",
    id: "uuid-dryrun-1",
    sid: "sid_dryrun_1",
    hosts: ["instructor@example.test"],
    metadata: { link_sid: "link_dryrun_1" },
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete webhook[key];
    else webhook[key] = value;
  }
  return JSON.stringify({ webhook });
}

const FIXTURES: Fixture[] = [
  {
    id: "mapping_create",
    group: "mapping",
    description: "Valid create maps to an existing synthetic session only",
    rawPayload: wrapperPayload(),
    expected: { status: "processed", mappingSessionId: "sess_existing_dryrun" },
  },
  {
    id: "mapping_update",
    group: "mapping",
    description: "Valid update maps to an existing synthetic session only",
    rawPayload: wrapperPayload({
      method: "update",
      reschedule_details: {
        new_start: new Date(START + HOUR).toISOString(),
        new_end: new Date(START + 2 * HOUR).toISOString(),
      },
    }),
    expected: { status: "processed", mappingSessionId: "sess_existing_dryrun" },
  },
  {
    id: "mapping_cancel",
    group: "mapping",
    description: "Valid cancel maps to an existing synthetic session only",
    rawPayload: wrapperPayload({ method: "cancel" }),
    expected: { status: "processed", mappingSessionId: "sess_existing_dryrun" },
  },
  {
    id: "mapping_optional_hosts_link",
    group: "mapping",
    description: "Unique existing-session SID match works with optional fields absent",
    rawPayload: JSON.stringify({
      webhook: {
        source: "neetoCal",
        method: "create",
        id: "uuid-dryrun-1",
        sid: "sid_dryrun_1",
      },
    }),
    expected: { status: "processed", mappingSessionId: "sess_existing_dryrun" },
  },
  {
    id: "missing_correlation",
    group: "correlation",
    description: "Absent wrapper sid is missing correlation",
    rawPayload: wrapperPayload({ sid: undefined }),
    expected: { status: "quarantined", quarantineReasonCode: "missing_correlation" },
  },
  {
    id: "unknown_booking_sid",
    group: "correlation",
    description: "No existing session for SID is quarantined",
    rawPayload: wrapperPayload({ sid: "sid_unmapped_dryrun" }),
    options: { matchingSessions: [], rowBookingSid: "sid_unmapped_dryrun" },
    expected: { status: "quarantined", quarantineReasonCode: "unknown_booking_sid" },
  },
  {
    id: "missing_correlation_row_fallback_ignored",
    group: "correlation",
    description: "Missing wrapper SID ignores a ledger row SID fallback",
    rawPayload: wrapperPayload({ sid: undefined }),
    options: { rowBookingSid: "sid_dryrun_1" },
    expected: { status: "quarantined", quarantineReasonCode: "missing_correlation" },
  },
  {
    id: "ambiguous_correlation",
    group: "correlation",
    description: "Two existing sessions share the SID",
    rawPayload: wrapperPayload(),
    options: {
      matchingSessions: [
        MATCHING_SESSION,
        { ...MATCHING_SESSION, id: "sess_existing_dryrun_2" },
      ],
    },
    expected: { status: "quarantined", quarantineReasonCode: "ambiguous_correlation" },
  },
  {
    id: "ambiguous_correlation_full_window",
    group: "correlation",
    description: "Full bounded correlation window is treated as uncertain",
    rawPayload: wrapperPayload(),
    options: { correlationLookupUncertain: true },
    expected: { status: "quarantined", quarantineReasonCode: "ambiguous_correlation" },
  },
  {
    id: "unmapped_host",
    group: "correlation",
    description: "Unknown host email is quarantined",
    rawPayload: wrapperPayload({ hosts: ["unknown-host@example.test"] }),
    expected: { status: "quarantined", quarantineReasonCode: "unmapped_host" },
  },
  {
    id: "unmapped_link",
    group: "correlation",
    description: "Unknown link SID is quarantined",
    rawPayload: wrapperPayload({ metadata: { link_sid: "link_other_dryrun" } }),
    expected: { status: "quarantined", quarantineReasonCode: "unmapped_link" },
  },
  {
    id: "conflicting_booking_time_range",
    group: "conflict",
    description: "Invalid reschedule interval is conflicting booking time",
    rawPayload: wrapperPayload({
      method: "update",
      reschedule_details: {
        new_start: new Date(START).toISOString(),
        new_end: new Date(START).toISOString(),
      },
    }),
    expected: {
      status: "quarantined",
      quarantineReasonCode: "conflicting_booking_time",
    },
  },
  {
    id: "conflicting_booking_time_overlap",
    group: "conflict",
    description: "Overlapping scheduled session for the instructor is a conflict",
    rawPayload: wrapperPayload({
      method: "update",
      reschedule_details: {
        new_start: new Date(START + HOUR).toISOString(),
        new_end: new Date(START + 2 * HOUR).toISOString(),
      },
    }),
    options: { hasConflictingScheduledSession: true },
    expected: {
      status: "quarantined",
      quarantineReasonCode: "conflicting_booking_time",
    },
  },
  {
    id: "unexpected_payment_event",
    group: "shape",
    description: "Payment event is quarantined with no accounting side effect",
    rawPayload: wrapperPayload({ method: "payment_completed" }),
    options: { rowType: "payment_completed" },
    expected: {
      status: "quarantined",
      quarantineReasonCode: "unexpected_payment_event",
    },
  },
  {
    id: "unrecognized_shape_legacy",
    group: "shape",
    description: "Non-wrapper flat legacy shape is quarantined",
    rawPayload: JSON.stringify({
      event: "booking_confirmed",
      data: { booking: { sid: "sid_dryrun_1" } },
    }),
    options: { rowType: "unknown" },
    expected: { status: "quarantined", quarantineReasonCode: "unrecognized_shape" },
  },
  {
    id: "unrecognized_shape_malformed",
    group: "shape",
    description: "Malformed JSON is quarantined defensively",
    rawPayload: "{not valid json",
    options: { rowType: "unknown" },
    expected: { status: "quarantined", quarantineReasonCode: "unrecognized_shape" },
  },
  {
    id: "unrecognized_shape_source",
    group: "shape",
    description: "Unexpected source is quarantined",
    rawPayload: wrapperPayload({ source: "otherVendor" }),
    options: { rowType: "unknown" },
    expected: { status: "quarantined", quarantineReasonCode: "unrecognized_shape" },
  },
  {
    id: "stale_update_after_cancel",
    group: "ordering",
    description: "Update arriving for canceled existing session is stale",
    rawPayload: wrapperPayload({ method: "update" }),
    options: {
      matchingSessions: [{ ...MATCHING_SESSION, status: "canceled" }],
    },
    expected: {
      status: "quarantined",
      quarantineReasonCode: "stale_or_out_of_order_event",
    },
  },
  {
    id: "vendor_error",
    group: "failure",
    description: "Vendor error wrapper quarantines without raw error text",
    rawPayload: wrapperPayload({ error: "synthetic vendor error text" }),
    expected: { status: "quarantined", quarantineReasonCode: "vendor_error" },
  },
  {
    id: "internal_error_failure_path",
    group: "failure",
    description: "Route failure marks internal_error (covered by route/convex tests)",
    failureReasonCode: "internal_error",
    expected: { status: "failed", quarantineReasonCode: "internal_error" },
  },
];

const failures: Array<{ id: string; detail: string }> = [];
const byGroup: Record<string, number> = {};
const byReason: Record<string, number> = {};
let networkCalls = 0;
let createdSessions = 0;

for (const fixture of FIXTURES) {
  byGroup[fixture.group] = (byGroup[fixture.group] ?? 0) + 1;

  if (fixture.failureReasonCode) {
    const code = fixture.failureReasonCode;
    const ok =
      NEETOCAL_QUARANTINE_REASON_CODES.includes(code) &&
      safeNeetoCalQuarantineSummary(code).length > 0;
    byReason[code] = (byReason[code] ?? 0) + 1;
    if (!ok) failures.push({ id: fixture.id, detail: "missing failure reason" });
    continue;
  }

  const rawPayload = fixture.rawPayload ?? "";
  const parsed = parseNeetoCalWebhookPayload(rawPayload);
  const decision = evaluateNeetoCalWebhookGuardrail({
    parsed,
    row: {
      type: fixture.options?.rowType ?? parsed.method ?? "unknown",
      bookingSid: fixture.options?.rowBookingSid ?? parsed.bookingSid,
      signatureValid: fixture.options?.signatureValid ?? true,
    },
    matchingSessions: fixture.options?.matchingSessions ?? [MATCHING_SESSION],
    instructor:
      fixture.options && "instructor" in fixture.options
        ? fixture.options.instructor ?? null
        : INSTRUCTOR,
    hasConflictingScheduledSession:
      fixture.options?.hasConflictingScheduledSession ?? false,
    correlationLookupUncertain:
      fixture.options?.correlationLookupUncertain ?? false,
    now: T0,
  });

  if (decision.status === "processed") {
    byReason.mapping_candidate = (byReason.mapping_candidate ?? 0) + 1;
    const ok =
      fixture.expected.status === "processed" &&
      decision.mappingSessionId === fixture.expected.mappingSessionId;
    if (!ok) {
      failures.push({
        id: fixture.id,
        detail: `expected ${JSON.stringify(fixture.expected)} got processed`,
      });
    }
  } else {
    byReason[decision.quarantineReasonCode] =
      (byReason[decision.quarantineReasonCode] ?? 0) + 1;
    const ok =
      fixture.expected.status === "quarantined" &&
      decision.quarantineReasonCode === fixture.expected.quarantineReasonCode;
    if (!ok) {
      failures.push({
        id: fixture.id,
        detail: `expected ${JSON.stringify(fixture.expected)} got ${decision.quarantineReasonCode}`,
      });
    }
  }

  // Pure evaluator never returns writes and never echoes synthetic raw values.
  const serialized = JSON.stringify(decision);
  for (const forbidden of [
    "instructor@example.test",
    "sid_dryrun_1",
    "uuid-dryrun-1",
    "link_dryrun_1",
  ]) {
    if (serialized.includes(forbidden)) {
      failures.push({
        id: fixture.id,
        detail: `decision echoed synthetic value ${forbidden}`,
      });
    }
  }
}

const summary = {
  dryRunFlags: {
    liveRead: false,
    liveWebhookAccess: false,
    liveWrite: false,
    autoCreateSessions: 0,
    autoMapSessions: 0,
    networkCalls,
    wroteAnything: false,
    createdSessions,
  },
  fixtures: {
    total: FIXTURES.length,
    passed: FIXTURES.length - failures.length,
    failed: failures.length,
    byGroup,
    byReason,
  },
  ok: failures.length === 0,
};
console.log(JSON.stringify(summary, null, 2));
if (failures.length > 0) {
  console.error(JSON.stringify(failures, null, 2));
  process.exitCode = 1;
}
