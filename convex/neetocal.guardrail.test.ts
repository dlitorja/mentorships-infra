/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const START = T0 + 4 * HOUR;

let hashSequence = 0;
function nextHash(): string {
  hashSequence += 1;
  return `guardrail_hash_${hashSequence}`;
}

function wrapperRaw(overrides: Record<string, unknown> = {}): string {
  const webhook: Record<string, unknown> = {
    source: "neetoCal",
    method: "create",
    id: "uuid-synthetic-1",
    sid: "sid_1",
    hosts: ["instructor@example.test"],
    metadata: { link_sid: "link_1" },
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete webhook[key];
    else webhook[key] = value;
  }
  return JSON.stringify({ webhook });
}

type SeededSession = {
  instructorId: Id<"instructors">;
  sessionId: Id<"sessions">;
};

type RecordedWebhookResult = {
  duplicate: boolean;
  id: Id<"neetocalWebhookEvents">;
  status: string;
};

type ProcessedWebhookResult = {
  updated: boolean;
  id: Id<"neetocalWebhookEvents">;
  status: string;
  processed: boolean;
  quarantineReasonCode: string | null;
  error: string | null;
  mappingSessionId: Id<"sessions"> | null;
};

async function seedExistingSession(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    bookingSid: string | null;
    instructorEmail: string;
    meetingSid: string;
    sessionStatus: "scheduled" | "completed" | "canceled" | "no_show";
    scheduledAt: number;
    deletedAt: number;
  }> = {}
): Promise<SeededSession> {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      email: overrides.instructorEmail ?? "instructor@example.test",
      neetoMeetingSid: overrides.meetingSid ?? "link_1",
    });
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "student_synthetic",
      scheduledAt: overrides.scheduledAt ?? START,
      status: overrides.sessionStatus ?? "scheduled",
      recordingConsent: false,
      ...(overrides.bookingSid === null
        ? {}
        : { neetoBookingSid: overrides.bookingSid ?? "sid_1" }),
      calendarSyncStatus: "synced",
      ...(overrides.deletedAt ? { deletedAt: overrides.deletedAt } : {}),
    });
    return { instructorId, sessionId };
  });
}

async function recordAndProcess(
  t: ReturnType<typeof convexTest>,
  rawPayload: string,
  options: {
    type?: string;
    bookingSid?: string;
    providerEventId?: string;
    signatureValid?: boolean;
    bodyHash?: string;
    receivedAt?: number;
  } = {}
): Promise<{
  recorded: RecordedWebhookResult;
  processed: ProcessedWebhookResult | null;
  row: Doc<"neetocalWebhookEvents"> | null;
}> {
  const bodyHash = options.bodyHash ?? nextHash();
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, {
    providerEventId: options.providerEventId,
    bodyHash,
    type: options.type ?? "create",
    bookingSid: options.bookingSid,
    receivedAt: options.receivedAt ?? T0,
    signatureValid: options.signatureValid ?? true,
    rawPayload,
  });
  if (recorded.duplicate) {
    return {
      recorded,
      processed: null,
      row: await t.run(async (ctx) => await ctx.db.get(recorded.id)),
    };
  }
  const processed = await t.mutation(internal.neetocal.processWebhookEvent, {
    id: recorded.id,
  });
  const row = await t.run(async (ctx) => await ctx.db.get(recorded.id));
  return { recorded, processed, row };
}

async function tableCounts(
  t: ReturnType<typeof convexTest>
): Promise<{ sessions: number; bookings: number; events: number }> {
  return await t.run(async (ctx) => ({
    sessions: (await ctx.db.query("sessions").collect()).length,
    bookings: (await ctx.db.query("bookings").collect()).length,
    events: (await ctx.db.query("neetocalWebhookEvents").collect()).length,
  }));
}

test("guardrail: maps create/update/cancel to an existing session only, no session/booking mutation", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);
  const before = await t.run(async (ctx) => await ctx.db.get(sessionId));

  for (const method of ["create", "update", "cancel"]) {
    const outcome = await recordAndProcess(
      t,
      wrapperRaw({ method }),
      { type: method, bookingSid: "sid_1" }
    );
    expect(outcome.recorded).toMatchObject({ duplicate: false, status: "received" });
    expect(outcome.processed).toMatchObject({
      updated: true,
      status: "processed",
      processed: true,
      quarantineReasonCode: null,
      error: null,
      mappingSessionId: sessionId,
    });
    expect(outcome.row).toMatchObject({
      status: "processed",
      mappingSessionId: sessionId,
      mappedBy: "neetocal_webhook",
    });
    expect(outcome.row?.quarantineReasonCode).toBeUndefined();
    expect(outcome.row?.error).toBeUndefined();
    expect(outcome.row?.mappedAt).toBeTypeOf("number");
    expect(outcome.row?.processedAt).toBeTypeOf("number");
  }

  const after = await t.run(async (ctx) => await ctx.db.get(sessionId));
  expect(after).toEqual(before);
  expect(await tableCounts(t)).toEqual({
    sessions: 1,
    bookings: 0,
    events: 3,
  });
});

test("guardrail: unknown booking SID is quarantined and creates zero sessions/bookings", async () => {
  const t = convexTest(schema, modules);
  const outcome = await recordAndProcess(t, wrapperRaw({ sid: "sid_unmapped" }), {
    bookingSid: "sid_unmapped",
  });

  expect(outcome.processed).toMatchObject({
    updated: true,
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unknown_booking_sid",
    error: "Unknown NeetoCal booking SID",
  });
  expect(outcome.row).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    error: "Unknown NeetoCal booking SID",
  });
  expect(outcome.row?.mappingSessionId).toBeUndefined();
  expect(outcome.row?.mappedAt).toBeUndefined();
  expect(JSON.stringify(outcome.processed)).not.toContain("sid_unmapped");
  expect(JSON.stringify(outcome.processed)).not.toContain("instructor@example.test");
  expect(await tableCounts(t)).toEqual({
    sessions: 0,
    bookings: 0,
    events: 1,
  });
});

test("guardrail: missing_correlation when wrapper sid is absent", async () => {
  const t = convexTest(schema, modules);
  const raw = wrapperRaw({ sid: undefined });
  const outcome = await recordAndProcess(t, raw, { type: "create" });
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "missing_correlation",
    error: "Missing NeetoCal booking correlation",
  });
  expect(outcome.row?.bookingSid).toBeUndefined();
  expect(outcome.row?.status).toBe("quarantined");
  expect(await tableCounts(t)).toEqual({ sessions: 0, bookings: 0, events: 1 });
});

test("guardrail: missing wrapper sid ignores a ledger row SID fallback and cannot map", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);
  const outcome = await recordAndProcess(
    t,
    wrapperRaw({ sid: undefined }),
    { type: "create", bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "missing_correlation",
    error: "Missing NeetoCal booking correlation",
  });
  expect(outcome.row?.mappingSessionId).toBeUndefined();
  expect(
    await t.run(async (ctx) => await ctx.db.get(sessionId))
  ).toMatchObject({ neetoBookingSid: "sid_1", status: "scheduled" });
});

test("guardrail: ambiguous_correlation when multiple existing sessions share a SID", async () => {
  const t = convexTest(schema, modules);
  const first = await seedExistingSession(t, { bookingSid: "sid_dup" });
  await t.run(async (ctx) => {
    await ctx.db.insert("sessions", {
      instructorId: first.instructorId,
      studentId: "student_synthetic_2",
      scheduledAt: START + HOUR,
      status: "scheduled",
      recordingConsent: false,
      neetoBookingSid: "sid_dup",
    });
  });

  const outcome = await recordAndProcess(t, wrapperRaw({ sid: "sid_dup" }), {
    bookingSid: "sid_dup",
  });
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "ambiguous_correlation",
    error: "Ambiguous NeetoCal booking correlation",
  });
  expect(outcome.row?.status).toBe("quarantined");
  expect(outcome.row?.mappingSessionId).toBeUndefined();
  expect((await tableCounts(t)).sessions).toBe(2);
});

test("guardrail: full bounded SID candidate window fails closed to ambiguous_correlation", async () => {
  const t = convexTest(schema, modules);
  const { instructorId } = await seedExistingSession(t, {
    bookingSid: "sid_window",
  });
  await t.run(async (ctx) => {
    for (let index = 0; index < 24; index += 1) {
      await ctx.db.insert("sessions", {
        instructorId,
        studentId: `student_window_${index}`,
        scheduledAt: START + (index + 1) * HOUR,
        status: "scheduled",
        recordingConsent: false,
        neetoBookingSid: "sid_window",
      });
    }
  });

  const outcome = await recordAndProcess(
    t,
    wrapperRaw({ sid: "sid_window" }),
    { bookingSid: "sid_window" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "ambiguous_correlation",
    error: "Ambiguous NeetoCal booking correlation",
  });
  expect(outcome.row?.mappingSessionId).toBeUndefined();
  expect((await tableCounts(t)).sessions).toBe(25);
});

test("guardrail: conflicting_booking_time when reschedule overlaps another scheduled session", async () => {
  const t = convexTest(schema, modules);
  const first = await seedExistingSession(t, { bookingSid: "sid_1" });
  await t.run(async (ctx) => {
    await ctx.db.insert("sessions", {
      instructorId: first.instructorId,
      studentId: "student_other",
      scheduledAt: START + 2 * HOUR,
      status: "scheduled",
      recordingConsent: false,
      neetoBookingSid: "sid_other",
    });
  });

  const outcome = await recordAndProcess(
    t,
    wrapperRaw({
      method: "update",
      reschedule_details: {
        new_start: new Date(START + 2 * HOUR).toISOString(),
        new_end: new Date(START + 3 * HOUR).toISOString(),
      },
    }),
    { type: "update", bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "conflicting_booking_time",
    error: "Conflicting NeetoCal booking time",
  });
  expect((await tableCounts(t)).sessions).toBe(2);
});

test("guardrail: conflicting_booking_time catches overlap with a different-start scheduled session", async () => {
  const t = convexTest(schema, modules);
  const first = await seedExistingSession(t, { bookingSid: "sid_1" });
  await t.run(async (ctx) => {
    await ctx.db.insert("sessions", {
      instructorId: first.instructorId,
      studentId: "student_overlap",
      scheduledAt: START + 90 * 60 * 1000,
      status: "scheduled",
      recordingConsent: false,
      neetoBookingSid: "sid_overlap",
    });
  });

  const outcome = await recordAndProcess(
    t,
    wrapperRaw({
      method: "update",
      reschedule_details: {
        new_start: new Date(START + 60 * 60 * 1000).toISOString(),
        new_end: new Date(START + 120 * 60 * 1000).toISOString(),
      },
    }),
    { type: "update", bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "conflicting_booking_time",
    error: "Conflicting NeetoCal booking time",
  });
  expect(outcome.row?.mappingSessionId).toBeUndefined();
});

test("guardrail: invalid reschedule time range is conflicting_booking_time", async () => {
  const t = convexTest(schema, modules);
  await seedExistingSession(t);
  const outcome = await recordAndProcess(
    t,
    wrapperRaw({
      method: "update",
      reschedule_details: {
        new_start: new Date(START).toISOString(),
        new_end: new Date(START).toISOString(),
      },
    }),
    { type: "update", bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "conflicting_booking_time",
  });
});

test("guardrail: unmapped_host for unknown host email or missing instructor mapping", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);

  const unknownHost = await recordAndProcess(
    t,
    wrapperRaw({ hosts: ["other@example.test"] }),
    { bookingSid: "sid_1" }
  );
  expect(unknownHost.processed).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unmapped_host",
    error: "Unmapped NeetoCal host",
  });
  expect(unknownHost.row?.mappingSessionId).toBeUndefined();
  expect(
    (await t.run(async (ctx) => await ctx.db.get(sessionId)))?.status
  ).toBe("scheduled");

  const missingInstructorT = convexTest(schema, modules);
  const orphan = await seedExistingSession(missingInstructorT);
  await missingInstructorT.run(async (ctx) => {
    await ctx.db.delete(orphan.instructorId);
  });
  const missingInstructor = await recordAndProcess(
    missingInstructorT,
    wrapperRaw(),
    { bookingSid: "sid_1" }
  );
  expect(missingInstructor.processed).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unmapped_host",
  });
  expect(
    await missingInstructorT.run(async (ctx) => await ctx.db.get(orphan.sessionId))
  ).toMatchObject({ status: "scheduled" });
});

test("guardrail: unmapped_link when metadata link does not match instructor meeting SID", async () => {
  const t = convexTest(schema, modules);
  await seedExistingSession(t, { meetingSid: "link_1" });
  const outcome = await recordAndProcess(
    t,
    wrapperRaw({ metadata: { link_sid: "link_other" } }),
    { bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unmapped_link",
    error: "Unmapped NeetoCal link",
  });
  expect(outcome.row?.mappingSessionId).toBeUndefined();
});

test("guardrail: unexpected_payment_event is quarantined and never mapped", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seedExistingSession(t);
  const outcome = await recordAndProcess(
    t,
    wrapperRaw({ method: "payment_completed" }),
    { type: "payment_completed", bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unexpected_payment_event",
    error: "Unexpected NeetoCal payment event",
  });
  expect(outcome.row?.status).toBe("quarantined");
  expect(outcome.row?.mappingSessionId).toBeUndefined();
  expect((await t.run(async (ctx) => await ctx.db.get(seeded.sessionId)))?.status).toBe(
    "scheduled"
  );
});

test("guardrail: unrecognized_shape and malformed JSON quarantine even with a matching SID", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);
  const before = await t.run(async (ctx) => await ctx.db.get(sessionId));

  const legacy = await recordAndProcess(
    t,
    JSON.stringify({
      event: "booking_confirmed",
      data: { booking: { sid: "sid_1" } },
    }),
    { type: "unknown", bookingSid: "sid_1" }
  );
  expect(legacy.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unrecognized_shape",
    error: "Unrecognized NeetoCal webhook shape",
  });
  expect(legacy.row?.mappingSessionId).toBeUndefined();

  const malformed = await recordAndProcess(t, "{not valid json", {
    type: "unknown",
    bookingSid: "sid_1",
  });
  expect(malformed.processed).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unrecognized_shape",
  });

  expect(await t.run(async (ctx) => await ctx.db.get(sessionId))).toEqual(before);
  expect((await tableCounts(t)).sessions).toBe(1);
  expect((await tableCounts(t)).bookings).toBe(0);
});

test("guardrail: stale_or_out_of_order_event for update/create on a canceled session", async () => {
  const t = convexTest(schema, modules);
  await seedExistingSession(t, { sessionStatus: "canceled" });
  const outcome = await recordAndProcess(t, wrapperRaw({ method: "update" }), {
    type: "update",
    bookingSid: "sid_1",
  });
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "stale_or_out_of_order_event",
    error: "Stale or out-of-order NeetoCal event",
  });
  expect(outcome.row?.status).toBe("quarantined");
});

test("guardrail: vendor_error is quarantined without echoing vendor error text", async () => {
  const t = convexTest(schema, modules);
  const outcome = await recordAndProcess(
    t,
    wrapperRaw({
      error: "synthetic vendor failure containing private@example.test",
    }),
    { bookingSid: "sid_1" }
  );
  expect(outcome.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "vendor_error",
    error: "Vendor reported a NeetoCal webhook error",
  });
  expect(outcome.row?.error).toBe("Vendor reported a NeetoCal webhook error");
  expect(JSON.stringify(outcome.processed)).not.toContain("private@example.test");
  expect(JSON.stringify(outcome.processed)).not.toContain("synthetic vendor failure");
  expect(outcome.row?.error).not.toContain("private@example.test");
  expect(outcome.row?.quarantineReasonCode).toBe("vendor_error");
});

test("guardrail: failed/internal_error row stays failed and process is idempotent", async () => {
  const t = convexTest(schema, modules);
  const raw = wrapperRaw();
  const bodyHash = nextHash();
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, {
    bodyHash,
    type: "create",
    bookingSid: "sid_1",
    receivedAt: T0,
    signatureValid: true,
    rawPayload: raw,
  });
  await t.mutation(internal.neetocal.markWebhookEvent, {
    id: recorded.id,
    status: "failed",
    error: "internal_error",
    quarantineReasonCode: "internal_error",
  });

  const processed = await t.mutation(internal.neetocal.processWebhookEvent, {
    id: recorded.id,
  });
  expect(processed).toMatchObject({
    updated: false,
    status: "failed",
    processed: false,
    quarantineReasonCode: "internal_error",
  });
  const row = await t.run(async (ctx) => await ctx.db.get(recorded.id));
  expect(row).toMatchObject({
    status: "failed",
    quarantineReasonCode: "internal_error",
    error: "internal_error",
  });
  expect(await tableCounts(t)).toEqual({ sessions: 0, bookings: 0, events: 1 });
});

test("guardrail: conditional fail only updates received rows and never overwrites committed results", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);

  const rawReceived = wrapperRaw({ method: "create" });
  const receivedRecord = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    {
      bodyHash: nextHash(),
      type: "create",
      bookingSid: "sid_1",
      receivedAt: T0,
      signatureValid: true,
      rawPayload: rawReceived,
    }
  );
  const failed = await t.mutation(internal.neetocal.failWebhookEvent, {
    id: receivedRecord.id,
  });
  expect(failed).toEqual({ updated: true });
  const failedRow = await t.run(async (ctx) => await ctx.db.get(receivedRecord.id));
  expect(failedRow).toMatchObject({
    status: "failed",
    quarantineReasonCode: "internal_error",
    error: "Internal NeetoCal webhook processing error",
  });
  expect(failedRow?.mappingSessionId).toBeUndefined();
  expect(failedRow?.mappedAt).toBeUndefined();

  const rawCommitted = wrapperRaw({ method: "update" });
  const committedRecord = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    {
      bodyHash: nextHash(),
      type: "update",
      bookingSid: "sid_1",
      receivedAt: T0 + 1,
      signatureValid: true,
      rawPayload: rawCommitted,
    }
  );
  await t.mutation(internal.neetocal.processWebhookEvent, {
    id: committedRecord.id,
  });
  const failAfterCommit = await t.mutation(internal.neetocal.failWebhookEvent, {
    id: committedRecord.id,
  });
  expect(failAfterCommit).toEqual({ updated: false });
  const committedRow = await t.run(
    async (ctx) => await ctx.db.get(committedRecord.id)
  );
  expect(committedRow).toMatchObject({
    status: "processed",
    mappingSessionId: sessionId,
    mappedBy: "neetocal_webhook",
  });
  expect(committedRow?.quarantineReasonCode).toBeUndefined();

  const quarantinedRecord = await recordAndProcess(
    t,
    wrapperRaw({ sid: "sid_unmapped_fail" }),
    { type: "create", bookingSid: "sid_unmapped_fail" }
  );
  expect(quarantinedRecord.processed).toMatchObject({
    status: "quarantined",
  });
  const failQuarantined = await t.mutation(internal.neetocal.failWebhookEvent, {
    id: quarantinedRecord.recorded.id,
  });
  expect(failQuarantined).toEqual({ updated: false });
  const quarantinedRow = await t.run(
    async (ctx) => await ctx.db.get(quarantinedRecord.recorded.id)
  );
  expect(quarantinedRow).toMatchObject({
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    error: "Unknown NeetoCal booking SID",
  });
});

test("guardrail: exact replay is a no-op with no duplicate row/alert/session", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);
  const raw = wrapperRaw();
  const bodyHash = "replay_hash_fixed";
  const first = await recordAndProcess(t, raw, {
    bookingSid: "sid_1",
    bodyHash,
  });
  expect(first.processed).toMatchObject({
    status: "processed",
    processed: true,
    mappingSessionId: sessionId,
  });

  const second = await recordAndProcess(t, raw, {
    bookingSid: "sid_1",
    bodyHash,
  });
  expect(second.recorded).toMatchObject({
    duplicate: true,
    id: first.recorded.id,
    status: "processed",
  });
  expect(second.processed).toBeNull();

  const reprocess = await t.mutation(internal.neetocal.processWebhookEvent, {
    id: first.recorded.id,
  });
  expect(reprocess).toMatchObject({
    updated: false,
    status: "processed",
    processed: true,
    mappingSessionId: sessionId,
  });

  expect(await tableCounts(t)).toEqual({
    sessions: 1,
    bookings: 0,
    events: 1,
  });
  const rows = await t.run(async (ctx) =>
    ctx.db.query("neetocalWebhookEvents").collect()
  );
  expect(rows[0]).toMatchObject({
    status: "processed",
    mappingSessionId: sessionId,
  });
});

test("guardrail: 30-day purge clears raw payload but keeps reason/mapping and dedupe", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedExistingSession(t);
  const raw = wrapperRaw();
  const bodyHash = "purge_guardrail_hash";
  const first = await recordAndProcess(t, raw, {
    bookingSid: "sid_1",
    bodyHash,
    receivedAt: T0,
  });
  expect(first.processed).toMatchObject({ status: "processed" });

  const purge = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now: T0 + 31 * 24 * HOUR,
  });
  expect(purge.purged).toBe(1);

  const row = await t.run(async (ctx) => await ctx.db.get(first.recorded.id));
  expect(row).toMatchObject({
    status: "processed",
    mappingSessionId: sessionId,
    mappedBy: "neetocal_webhook",
    rawPayload: "",
  });
  expect(row?.rawPayloadPurgedAt).toBeTypeOf("number");
  expect(row?.mappedAt).toBeTypeOf("number");

  const duplicate = await t.mutation(internal.neetocal.recordWebhookEvent, {
    bodyHash,
    type: "create",
    bookingSid: "sid_1",
    receivedAt: T0 + 31 * 24 * HOUR,
    signatureValid: true,
    rawPayload: raw,
  });
  expect(duplicate).toMatchObject({
    duplicate: true,
    id: first.recorded.id,
    status: "processed",
  });
  expect((await tableCounts(t)).sessions).toBe(1);
});

test("guardrail: wrapper shared booking UUID is never treated as providerEventId", async () => {
  const t = convexTest(schema, modules);
  await seedExistingSession(t);
  for (const method of ["create", "update", "cancel"]) {
    const outcome = await recordAndProcess(t, wrapperRaw({ method }), {
      type: method,
      bookingSid: "sid_1",
    });
    expect(outcome.recorded.duplicate).toBe(false);
    expect(outcome.row?.providerEventId).toBeUndefined();
    expect(outcome.row?.status).toBe("processed");
  }
  expect(await tableCounts(t)).toEqual({ sessions: 1, bookings: 0, events: 3 });
});
