/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import schema from "./schema";

/**
 * Staging-safety proof harness for the existing NeetoCal guardrail/mapping
 * path. Uses only in-memory convex-test data and synthetic `.test` fixtures;
 * no live vendor event, staging mutation, signature bypass, or production
 * behavior is involved.
 *
 * The object-array `hosts` shape mirrors the vendor payload shape observed in
 * the synthetic `8wqtujz` retest, while the mapping lookup uses the real
 * `sessions.by_neetoBookingSid` index and `processWebhookEvent` projection.
 */

const modules = import.meta.glob("./**/*.ts");
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;
const START = T0 + 4 * HOUR;

const SYNTHETIC_BOOKING_SID = "sid_synthetic_mapped_proof";
const SYNTHETIC_BOOKING_UUID = "uuid-synthetic-mapped-proof";
const SYNTHETIC_MEETING_SID = "link_synthetic_mapped_proof";
const SYNTHETIC_HOST_EMAIL = "host-synthetic@example.test";
const SYNTHETIC_HOST_EMAIL_UPPER = "  HOST-SYNTHETIC@Example.Test  ";
const SYNTHETIC_STUDENT_ID = "student_synthetic_mapped_proof";

type ProofMethod = "create" | "update" | "cancel";

function objectHostsWrapper(
  method: ProofMethod,
  overrides: Record<string, unknown> = {}
): string {
  const webhook: Record<string, unknown> = {
    source: "neetoCal",
    method,
    id: SYNTHETIC_BOOKING_UUID,
    sid: SYNTHETIC_BOOKING_SID,
    ...(method === "cancel"
      ? {}
      : {
          hosts: [
            { name: "Synthetic Host", email: SYNTHETIC_HOST_EMAIL_UPPER },
            { name: "Synthetic Host Duplicate", email: SYNTHETIC_HOST_EMAIL },
          ],
          metadata: { link_sid: SYNTHETIC_MEETING_SID },
        }),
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

async function seedSyntheticMappedSession(
  t: ReturnType<typeof convexTest>
): Promise<SeededSession> {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      email: SYNTHETIC_HOST_EMAIL,
      neetoMeetingSid: SYNTHETIC_MEETING_SID,
    });
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: SYNTHETIC_STUDENT_ID,
      scheduledAt: START,
      status: "scheduled",
      recordingConsent: false,
      neetoBookingSid: SYNTHETIC_BOOKING_SID,
      calendarSyncStatus: "synced",
    });
    return { instructorId, sessionId };
  });
}

async function recordAndProcess(
  t: ReturnType<typeof convexTest>,
  rawPayload: string,
  options: {
    type: ProofMethod;
    bodyHash: string;
    signatureValid?: boolean;
  }
): Promise<{
  recorded: { duplicate: boolean; id: Id<"neetocalWebhookEvents">; status: string };
  processed: {
    updated: boolean;
    id: Id<"neetocalWebhookEvents">;
    status: string;
    processed: boolean;
    quarantineReasonCode: string | null;
    error: string | null;
    mappingSessionId: Id<"sessions"> | null;
  };
  row: Doc<"neetocalWebhookEvents"> | null;
}> {
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, {
    type: options.type,
    bookingSid: SYNTHETIC_BOOKING_SID,
    bodyHash: options.bodyHash,
    receivedAt: T0,
    signatureValid: options.signatureValid ?? true,
    rawPayload,
  });
  if (recorded.duplicate) {
    return {
      recorded,
      processed: {
        updated: false,
        id: recorded.id,
        status: recorded.status,
        processed: false,
        quarantineReasonCode: null,
        error: null,
        mappingSessionId: null,
      },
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

test("mapped-proof: unmatched object-array hosts create/update/cancel quarantine unknown_booking_sid with zero projection", async () => {
  const t = convexTest(schema, modules);

  for (const method of ["create", "update", "cancel"] as const) {
    const outcome = await recordAndProcess(t, objectHostsWrapper(method), {
      type: method,
      bodyHash: `unmatched_object_hosts_${method}`,
    });

    expect(outcome.recorded.duplicate).toBe(false);
    expect(outcome.processed).toMatchObject({
      updated: true,
      status: "quarantined",
      processed: false,
      quarantineReasonCode: "unknown_booking_sid",
      error: "Unknown NeetoCal booking SID",
    });
    expect(outcome.row).toMatchObject({
      type: method,
      bookingSid: SYNTHETIC_BOOKING_SID,
      status: "quarantined",
      signatureValid: true,
      quarantineReasonCode: "unknown_booking_sid",
      error: "Unknown NeetoCal booking SID",
    });
    expect(outcome.row?.mappingSessionId).toBeUndefined();
    expect(outcome.row?.mappedAt).toBeUndefined();
    expect(outcome.row?.mappedBy).toBeUndefined();
    expect(JSON.stringify(outcome.processed)).not.toContain("host-synthetic");
    expect(JSON.stringify(outcome.processed)).not.toContain("Synthetic Host");
  }

  expect(await tableCounts(t)).toEqual({ sessions: 0, bookings: 0, events: 3 });
});

test("mapped-proof: existing synthetic session maps object-array hosts lifecycle to processed without mutating projection", async () => {
  const t = convexTest(schema, modules);
  const { instructorId, sessionId } = await seedSyntheticMappedSession(t);
  const beforeInstructor = await t.run(async (ctx) => await ctx.db.get(instructorId));
  const beforeSession = await t.run(async (ctx) => await ctx.db.get(sessionId));

  for (const method of ["create", "update", "cancel"] as const) {
    const outcome = await recordAndProcess(t, objectHostsWrapper(method), {
      type: method,
      bodyHash: `mapped_object_hosts_${method}`,
    });

    expect(outcome.recorded.duplicate).toBe(false);
    expect(outcome.processed).toMatchObject({
      updated: true,
      status: "processed",
      processed: true,
      quarantineReasonCode: null,
      error: null,
      mappingSessionId: sessionId,
    });
    expect(outcome.row).toMatchObject({
      type: method,
      bookingSid: SYNTHETIC_BOOKING_SID,
      status: "processed",
      signatureValid: true,
      mappingSessionId: sessionId,
      mappedBy: "neetocal_webhook",
    });
    expect(outcome.row?.quarantineReasonCode).toBeUndefined();
    expect(outcome.row?.error).toBeUndefined();
    expect(outcome.row?.mappedAt).toBeTypeOf("number");
    expect(outcome.row?.processedAt).toBeTypeOf("number");
  }

  expect(await t.run(async (ctx) => await ctx.db.get(instructorId))).toEqual(
    beforeInstructor
  );
  expect(await t.run(async (ctx) => await ctx.db.get(sessionId))).toEqual(
    beforeSession
  );
  expect(await tableCounts(t)).toEqual({ sessions: 1, bookings: 0, events: 3 });
});

test("mapped-proof: malformed object-array hosts and invalid signatures never map even with a matching session", async () => {
  const t = convexTest(schema, modules);
  const { sessionId } = await seedSyntheticMappedSession(t);
  const beforeSession = await t.run(async (ctx) => await ctx.db.get(sessionId));

  const malformedHosts = await recordAndProcess(
    t,
    objectHostsWrapper("create", {
      hosts: [{ name: "Synthetic Host" }],
    }),
    { type: "create", bodyHash: "malformed_object_hosts" }
  );
  expect(malformedHosts.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unrecognized_shape",
    error: "Unrecognized NeetoCal webhook shape",
  });
  expect(malformedHosts.row?.mappingSessionId).toBeUndefined();

  const invalidSignature = await recordAndProcess(
    t,
    objectHostsWrapper("update"),
    {
      type: "update",
      bodyHash: "invalid_signature_object_hosts",
      signatureValid: false,
    }
  );
  expect(invalidSignature.processed).toMatchObject({
    status: "quarantined",
    processed: false,
    quarantineReasonCode: "unrecognized_shape",
    error: "Unrecognized NeetoCal webhook shape",
  });
  expect(invalidSignature.row?.signatureValid).toBe(false);
  expect(invalidSignature.row?.mappingSessionId).toBeUndefined();

  expect(await t.run(async (ctx) => await ctx.db.get(sessionId))).toEqual(
    beforeSession
  );
  expect(await tableCounts(t)).toEqual({ sessions: 1, bookings: 0, events: 2 });
});
