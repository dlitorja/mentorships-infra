/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const T0 = 1_800_000_000_000;
const BOOKING_SID = "8wqtujz";
const INSTRUCTOR_NAME = "Synthetic NeetoCal Staging Proof Instructor";
const INSTRUCTOR_EMAIL = "synthetic.neetocal.instructor@example.test";
const STUDENT_ID = "synthetic.neetocal.student@example.test";

function cancelWrapper(
  bookingSid: string,
  overrides: Record<string, unknown> = {}
): string {
  const webhook: Record<string, unknown> = {
    source: "neetoCal",
    method: "cancel",
    id: "uuid-synthetic-cancel-proof",
    sid: bookingSid,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete webhook[key];
    else webhook[key] = value;
  }
  return JSON.stringify({ webhook });
}

function createWrapper(bookingSid: string): string {
  return JSON.stringify({
    webhook: {
      source: "neetoCal",
      method: "create",
      id: "uuid-synthetic-create-proof",
      sid: bookingSid,
      hosts: [
        { name: "Synthetic Host", email: "synthetic.host@example.test" },
      ],
    },
  });
}

async function seedQuarantinedEvent(
  t: ReturnType<typeof convexTest>,
  options: {
    type: "create" | "cancel";
    bookingSid: string;
    bodyHash: string;
    rawPayload: string;
  }
): Promise<Id<"neetocalWebhookEvents">> {
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, {
    bodyHash: options.bodyHash,
    type: options.type,
    bookingSid: options.bookingSid,
    receivedAt: T0,
    signatureValid: true,
    rawPayload: options.rawPayload,
  });
  expect(recorded.duplicate).toBe(false);
  const processed = await t.mutation(internal.neetocal.processWebhookEvent, {
    id: recorded.id,
  });
  expect(processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unknown_booking_sid",
  });
  return recorded.id;
}

type ProofCounts = {
  sessions: number;
  instructors: number;
  bookings: number;
  events: number;
};

async function counts(
  t: ReturnType<typeof convexTest>
): Promise<ProofCounts> {
  return await t.run(async (ctx): Promise<ProofCounts> => ({
    sessions: (await ctx.db.query("sessions").collect()).length,
    instructors: (await ctx.db.query("instructors").collect()).length,
    bookings: (await ctx.db.query("bookings").collect()).length,
    events: (await ctx.db.query("neetocalWebhookEvents").collect()).length,
  }));
}

test("synthetic proof provisioning maps a hostless cancel event to one synthetic session via the real guardrail path, idempotently", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const eventId = await seedQuarantinedEvent(t, {
    type: "cancel",
    bookingSid: BOOKING_SID,
    bodyHash: "synthetic_cancel_proof",
    rawPayload: cancelWrapper(BOOKING_SID),
  });
  expect(await counts(t)).toEqual({
    sessions: 0,
    instructors: 0,
    bookings: 0,
    events: 1,
  });

  const result = await t.mutation(
    internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
    {
      confirmSynthetic: true,
      bookingSid: BOOKING_SID,
      instructorName: INSTRUCTOR_NAME,
      instructorEmail: INSTRUCTOR_EMAIL,
      studentId: STUDENT_ID,
      scheduledAt: T0,
    }
  );

  expect(result).toMatchObject({
    bookingSid: BOOKING_SID,
    eventId,
    eventType: "cancel",
    createdInstructor: true,
    createdSession: true,
    alreadyMapped: false,
  });
  expect(result.processed).toMatchObject({
    status: "processed",
    processed: true,
    quarantineReasonCode: null,
    error: null,
  });
  expect(result.processed.mappingSessionId).toBe(result.sessionId);

  const instructor: Doc<"instructors"> | null = await t.run(
    (ctx): Promise<Doc<"instructors"> | null> => ctx.db.get(result.instructorId)
  );
  expect(instructor).toMatchObject({
    name: INSTRUCTOR_NAME,
    email: INSTRUCTOR_EMAIL,
    isActive: false,
    isListed: false,
    isNew: false,
  });
  expect(instructor?.deletedAt).toBeUndefined();

  const session: Doc<"sessions"> | null = await t.run(
    (ctx): Promise<Doc<"sessions"> | null> => ctx.db.get(result.sessionId)
  );
  expect(session).toMatchObject({
    instructorId: result.instructorId,
    studentId: STUDENT_ID,
    scheduledAt: T0,
    status: "scheduled",
    recordingConsent: false,
    neetoBookingSid: BOOKING_SID,
    calendarSyncStatus: "synced",
  });
  expect(session?.notes).toContain("Synthetic staging-only NeetoCal mapped-proof fixture");

  const row: Doc<"neetocalWebhookEvents"> | null = await t.run(
    (ctx): Promise<Doc<"neetocalWebhookEvents"> | null> =>
      ctx.db.get(eventId)
  );
  expect(row).toMatchObject({
    type: "cancel",
    status: "processed",
    signatureValid: true,
    mappingSessionId: result.sessionId,
    mappedBy: "neetocal_webhook",
  });
  expect(row?.quarantineReasonCode).toBeUndefined();
  expect(row?.error).toBeUndefined();
  expect(row?.mappedAt).toBeTypeOf("number");
  expect(row?.processedAt).toBeTypeOf("number");

  expect(await counts(t)).toEqual({
    sessions: 1,
    instructors: 1,
    bookings: 0,
    events: 1,
  });

  const mappedAt = row?.mappedAt;
  const replay = await t.mutation(
    internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
    {
      confirmSynthetic: true,
      bookingSid: BOOKING_SID,
      instructorName: INSTRUCTOR_NAME,
      instructorEmail: INSTRUCTOR_EMAIL,
      studentId: STUDENT_ID,
      scheduledAt: T0,
    }
  );
  expect(replay).toMatchObject({
    bookingSid: BOOKING_SID,
    instructorId: result.instructorId,
    sessionId: result.sessionId,
    eventId,
    eventType: "cancel",
    createdInstructor: false,
    createdSession: false,
    alreadyMapped: true,
  });
  expect(replay.processed).toMatchObject({
    status: "processed",
    processed: true,
    mappingSessionId: result.sessionId,
    quarantineReasonCode: null,
    error: null,
  });
  expect(
    (
      await t.run(
        (ctx): Promise<Doc<"neetocalWebhookEvents"> | null> =>
          ctx.db.get(eventId)
      )
    )?.mappedAt
  ).toBe(mappedAt);
  expect(await counts(t)).toEqual({
    sessions: 1,
    instructors: 1,
    bookings: 0,
    events: 1,
  });
});

test("synthetic proof provisioning rejects non-.test identities, non-synthetic names, unapproved booking SIDs, and ineligible events without writes", async (): Promise<void> => {
  const t = convexTest(schema, modules);
  const validArgs = {
    confirmSynthetic: true as const,
    bookingSid: BOOKING_SID,
    instructorName: INSTRUCTOR_NAME,
    instructorEmail: INSTRUCTOR_EMAIL,
    studentId: STUDENT_ID,
    scheduledAt: T0,
  };

  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, instructorEmail: "instructor@example.com" }
    )
  ).rejects.toThrow(".test");
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, studentId: "student-not-synthetic" }
    )
  ).rejects.toThrow(".test");
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, instructorName: "Real Instructor" }
    )
  ).rejects.toThrow("clearly synthetic");
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, bookingSid: "bad sid!" }
    )
  ).rejects.toThrow("synthetic-safe");
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, bookingSid: "abc123" }
    )
  ).rejects.toThrow("approved synthetic staging proof booking");
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      { ...validArgs, bookingSid: "synthetic_other" }
    )
  ).rejects.toThrow("approved synthetic staging proof booking");
  expect(await counts(t)).toEqual({
    sessions: 0,
    instructors: 0,
    bookings: 0,
    events: 0,
  });

  await seedQuarantinedEvent(t, {
    type: "create",
    bookingSid: BOOKING_SID,
    bodyHash: "synthetic_create_only",
    rawPayload: createWrapper(BOOKING_SID),
  });
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      validArgs
    )
  ).rejects.toThrow("hostless synthetic cancel event");

  await seedQuarantinedEvent(t, {
    type: "cancel",
    bookingSid: BOOKING_SID,
    bodyHash: "synthetic_hosted_cancel",
    rawPayload: cancelWrapper(BOOKING_SID, {
      hosts: [
        { name: "Synthetic Host", email: "synthetic.host@example.test" },
      ],
    }),
  });
  await expect(
    t.mutation(
      internal.neetocalSyntheticProof.provisionSyntheticCancelProof,
      validArgs
    )
  ).rejects.toThrow("hostless synthetic cancel event");

  expect(await counts(t)).toEqual({
    sessions: 0,
    instructors: 0,
    bookings: 0,
    events: 2,
  });
});
