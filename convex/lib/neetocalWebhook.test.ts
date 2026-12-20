import { expect, test } from "vitest";
import {
  NEETOCAL_QUARANTINE_REASON_CODES,
  evaluateNeetoCalWebhookGuardrail,
  parseNeetoCalWebhookPayload,
  safeNeetoCalQuarantineSummary,
  type GuardrailInstructor,
  type GuardrailSession,
  type NeetoCalGuardrailDecision,
  type NeetoCalQuarantineReasonCode,
} from "./neetocalWebhook";

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const START = T0 + 4 * HOUR;

const INSTRUCTOR: GuardrailInstructor = {
  email: "instructor@example.test",
  neetoMeetingSid: "link_1",
};

const MATCHING_SESSION: GuardrailSession = {
  id: "sess_existing_1",
  status: "scheduled",
  scheduledAt: START,
};

function wrapperBody(
  overrides: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    webhook: {
      source: "neetoCal",
      method: "create",
      id: "uuid-synthetic-1",
      sid: "sid_synthetic_1",
      hosts: ["instructor@example.test"],
      metadata: { link_sid: "link_1" },
      ...overrides,
    },
  });
}

function evaluate(
  rawPayload: string,
  options: {
    matchingSessions?: GuardrailSession[];
    instructor?: GuardrailInstructor;
    hasConflictingScheduledSession?: boolean;
    correlationLookupUncertain?: boolean;
    rowBookingSid?: string;
    rowType?: string;
    signatureValid?: boolean;
  } = {}
): NeetoCalGuardrailDecision {
  const parsed = parseNeetoCalWebhookPayload(rawPayload);
  return evaluateNeetoCalWebhookGuardrail({
    parsed,
    row: {
      type: options.rowType ?? parsed.method ?? "unknown",
      bookingSid: options.rowBookingSid ?? parsed.bookingSid,
      signatureValid: options.signatureValid ?? true,
    },
    matchingSessions: options.matchingSessions ?? [MATCHING_SESSION],
    instructor:
      options.instructor === undefined ? INSTRUCTOR : options.instructor,
    hasConflictingScheduledSession:
      options.hasConflictingScheduledSession ?? false,
    correlationLookupUncertain: options.correlationLookupUncertain,
    now: T0,
  });
}

function expectQuarantine(
  decision: NeetoCalGuardrailDecision,
  reasonCode: NeetoCalQuarantineReasonCode
): void {
  expect(decision).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: reasonCode,
    error: safeNeetoCalQuarantineSummary(reasonCode),
  });
  expect(decision.mappingSessionId).toBeUndefined();
  expect(decision.mappedAt).toBeUndefined();
}

test("reason-code list covers the approved N2-A taxonomy and safe summaries", () => {
  expect([...NEETOCAL_QUARANTINE_REASON_CODES]).toEqual([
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
  ]);
  for (const reason of NEETOCAL_QUARANTINE_REASON_CODES) {
    const summary = safeNeetoCalQuarantineSummary(reason);
    expect(summary.length).toBeGreaterThan(0);
    expect(summary).not.toContain("@");
    expect(summary).not.toContain("sid_synthetic");
    expect(summary).not.toContain("uuid-synthetic");
  }
});

test("mapping candidates map to an existing session only (create/update/cancel)", () => {
  for (const method of ["create", "update", "cancel"] as const) {
    const decision = evaluate(wrapperBody({ method }));
    expect(decision).toMatchObject({
      status: "processed",
      mappingSessionId: "sess_existing_1",
      mappedBy: "neetocal_webhook",
      mappedAt: T0,
    });
    expect(decision.quarantineReasonCode).toBeUndefined();
    expect(decision.error).toBeUndefined();
  }
});

test("optional hosts and link may be absent on a unique existing-session match", () => {
  const body = JSON.stringify({
    webhook: {
      source: "neetoCal",
      method: "create",
      id: "uuid-synthetic-1",
      sid: "sid_synthetic_1",
    },
  });
  const parsed = parseNeetoCalWebhookPayload(body);
  expect(parsed).toMatchObject({
    recognizedShape: true,
    method: "create",
    bookingSid: "sid_synthetic_1",
    hasHostsField: false,
  });
  expect(evaluate(body)).toMatchObject({
    status: "processed",
    mappingSessionId: "sess_existing_1",
  });
});

test("cancel on an already-canceled existing session is an allowed no-op mapping", () => {
  const decision = evaluate(wrapperBody({ method: "cancel" }), {
    matchingSessions: [{ ...MATCHING_SESSION, status: "canceled" }],
  });
  expect(decision).toMatchObject({
    status: "processed",
    mappingSessionId: "sess_existing_1",
  });
});

test("missing_correlation when wrapper sid is absent or blank", () => {
  for (const sid of [undefined, "", "   "]) {
    const body = wrapperBody(sid === undefined ? { sid: undefined } : { sid });
    expectQuarantine(evaluate(body), "missing_correlation");
  }
});

test("unknown_booking_sid when no existing session matches", () => {
  expectQuarantine(
    evaluate(wrapperBody(), { matchingSessions: [] }),
    "unknown_booking_sid"
  );
});

test("missing wrapper SID ignores row bookingSid fallback and never maps", () => {
  expectQuarantine(
    evaluate(wrapperBody({ sid: undefined }), {
      rowBookingSid: "sid_synthetic_1",
    }),
    "missing_correlation"
  );
});

test("uncertain bounded correlation window quarantines as ambiguous", () => {
  expectQuarantine(
    evaluate(wrapperBody(), {
      matchingSessions: [MATCHING_SESSION],
      correlationLookupUncertain: true,
    }),
    "ambiguous_correlation"
  );
});

test("ambiguous_correlation when multiple existing sessions share the SID", () => {
  expectQuarantine(
    evaluate(wrapperBody(), {
      matchingSessions: [MATCHING_SESSION, { ...MATCHING_SESSION, id: "sess_2" }],
    }),
    "ambiguous_correlation"
  );
});

test("conflicting_booking_time for invalid range or overlapping scheduled session", () => {
  const invalidRange = wrapperBody({
    method: "update",
    reschedule_details: {
      new_start: new Date(START).toISOString(),
      new_end: new Date(START).toISOString(),
    },
  });
  expectQuarantine(evaluate(invalidRange), "conflicting_booking_time");

  const validRange = wrapperBody({
    method: "update",
    reschedule_details: {
      new_start: new Date(START + HOUR).toISOString(),
      new_end: new Date(START + 2 * HOUR).toISOString(),
    },
  });
  expectQuarantine(
    evaluate(validRange, { hasConflictingScheduledSession: true }),
    "conflicting_booking_time"
  );
  expect(evaluate(validRange)).toMatchObject({ status: "processed" });
});

test("unmapped_host for unknown, mismatched, empty, or missing instructor mapping", () => {
  expectQuarantine(
    evaluate(wrapperBody({ hosts: ["other@example.test"] })),
    "unmapped_host"
  );
  expectQuarantine(evaluate(wrapperBody({ hosts: [] })), "unmapped_host");
  expectQuarantine(
    evaluate(wrapperBody({ hosts: ["instructor@example.test", "other@example.test"] })),
    "unmapped_host"
  );
  expectQuarantine(
    evaluate(wrapperBody(), { instructor: null }),
    "unmapped_host"
  );
  expectQuarantine(
    evaluate(wrapperBody(), {
      instructor: { ...INSTRUCTOR, deletedAt: T0 },
    }),
    "unmapped_host"
  );
});

test("unmapped_link for unknown link or missing instructor meeting SID", () => {
  expectQuarantine(
    evaluate(wrapperBody({ metadata: { link_sid: "link_other" } })),
    "unmapped_link"
  );
  expectQuarantine(
    evaluate(wrapperBody(), {
      instructor: { email: "instructor@example.test" },
    }),
    "unmapped_link"
  );
});

test("unexpected_payment_event is quarantined with no accounting side effect", () => {
  expectQuarantine(
    evaluate(wrapperBody({ method: "payment_completed" }), {
      rowType: "payment_completed",
    }),
    "unexpected_payment_event"
  );
  expectQuarantine(
    evaluate(
      wrapperBody({
        method: "create",
        metadata: { link_sid: "link_1", event_type: "refund_created" },
      })
    ),
    "unexpected_payment_event"
  );
});

test("unrecognized_shape covers non-wrapper, malformed, invalid fields, and bad times", () => {
  const cases = [
    "{not json",
    JSON.stringify({ event: "booking_confirmed", data: { booking: { sid: "s1" } } }),
    wrapperBody({ source: "otherVendor" }),
    wrapperBody({ method: "reschedule" }),
    wrapperBody({ id: "" }),
    wrapperBody({ sid: { nested: "x" } }),
    wrapperBody({ hosts: [123] }),
    wrapperBody({ metadata: { link_sid: 123 } }),
    wrapperBody({
      method: "update",
      reschedule_details: { new_start: "not-a-date", new_end: START },
    }),
    wrapperBody({
      method: "update",
      reschedule_details: { new_start: START },
    }),
  ];
  for (const body of cases) {
    expectQuarantine(
      evaluate(body, { rowType: "unknown" }),
      "unrecognized_shape"
    );
  }
});

test("stale_or_out_of_order_event for resurrecting/updating non-scheduled sessions", () => {
  for (const status of ["canceled", "completed", "no_show"]) {
    expectQuarantine(
      evaluate(wrapperBody({ method: "update" }), {
        matchingSessions: [{ ...MATCHING_SESSION, status }],
      }),
      "stale_or_out_of_order_event"
    );
    expectQuarantine(
      evaluate(wrapperBody({ method: "create" }), {
        matchingSessions: [{ ...MATCHING_SESSION, status }],
      }),
      "stale_or_out_of_order_event"
    );
  }
  for (const status of ["completed", "no_show"]) {
    expectQuarantine(
      evaluate(wrapperBody({ method: "cancel" }), {
        matchingSessions: [{ ...MATCHING_SESSION, status }],
      }),
      "stale_or_out_of_order_event"
    );
  }
});

test("vendor_error is quarantined with no raw vendor error text", () => {
  const body = wrapperBody({
    error: "synthetic vendor failure containing private@example.test",
  });
  const decision = evaluate(body);
  expectQuarantine(decision, "vendor_error");
  const serialized = JSON.stringify(decision);
  expect(serialized).not.toContain("synthetic vendor failure");
  expect(serialized).not.toContain("private@example.test");
});

test("decisions never echo raw hosts, link, SID, UUID, or email values", () => {
  const bodies = [
    wrapperBody({ hosts: ["other@example.test"] }),
    wrapperBody({ metadata: { link_sid: "link_other" } }),
    wrapperBody(),
  ];
  for (const body of bodies) {
    const decision = evaluate(body);
    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain("other@example.test");
    expect(serialized).not.toContain("instructor@example.test");
    expect(serialized).not.toContain("link_other");
    expect(serialized).not.toContain("link_1");
    expect(serialized).not.toContain("sid_synthetic_1");
    expect(serialized).not.toContain("uuid-synthetic-1");
  }
});

test("signature-invalid seeded rows never map", () => {
  expectQuarantine(
    evaluate(wrapperBody(), { signatureValid: false }),
    "unrecognized_shape"
  );
});
