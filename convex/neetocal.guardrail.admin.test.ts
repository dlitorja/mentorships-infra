/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

let hashSequence = 0;
function nextHash(): string {
  hashSequence += 1;
  return `admin_guardrail_hash_${hashSequence}`;
}

async function seedAdmin(
  t: ReturnType<typeof convexTest>,
  subject: string
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: `${subject}@example.test`,
      role: "admin",
    });
  });
}

async function seedStudent(
  t: ReturnType<typeof convexTest>,
  subject: string
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: `${subject}@example.test`,
      role: "student",
    });
  });
}

async function seedEvent(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    providerEventId: string;
    bodyHash: string;
    type: string;
    bookingSid: string;
    status: "received" | "processed" | "quarantined" | "failed";
    quarantineReasonCode:
      | "missing_correlation"
      | "unknown_booking_sid"
      | "unmapped_host"
      | "internal_error";
    error: string;
    rawPayload: string;
  }> = {}
): Promise<Id<"neetocalWebhookEvents">> {
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, {
    providerEventId: overrides.providerEventId ?? nextHash(),
    bodyHash: overrides.bodyHash ?? nextHash(),
    type: overrides.type ?? "create",
    bookingSid: overrides.bookingSid ?? "sid_admin_1",
    receivedAt: T0,
    signatureValid: true,
    rawPayload:
      overrides.rawPayload ??
      JSON.stringify({
        webhook: {
          source: "neetoCal",
          method: "create",
          id: "uuid-admin-synthetic",
          sid: overrides.bookingSid ?? "sid_admin_1",
          hosts: ["instructor@example.test"],
          metadata: { link_sid: "link_1" },
        },
      }),
  });
  if (overrides.status && overrides.status !== "received") {
    await t.mutation(internal.neetocal.markWebhookEvent, {
      id: recorded.id,
      status: overrides.status,
      ...(overrides.error ? { error: overrides.error } : {}),
      ...(overrides.quarantineReasonCode
        ? { quarantineReasonCode: overrides.quarantineReasonCode }
        : {}),
    });
  }
  return recorded.id;
}

async function seedSession(
  t: ReturnType<typeof convexTest>,
  options: { bookingSid?: string; deletedAt?: number } = {}
): Promise<{ instructorId: Id<"instructors">; sessionId: Id<"sessions"> }> {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      email: "instructor@example.test",
      neetoMeetingSid: "link_1",
    });
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "student_admin_synthetic",
      scheduledAt: T0 + 4 * HOUR,
      status: "scheduled",
      recordingConsent: false,
      ...(options.bookingSid ? { neetoBookingSid: options.bookingSid } : {}),
      ...(options.deletedAt ? { deletedAt: options.deletedAt } : {}),
    });
    return { instructorId, sessionId };
  });
}

async function counts(
  t: ReturnType<typeof convexTest>
): Promise<{ sessions: number; bookings: number }> {
  return await t.run(async (ctx) => ({
    sessions: (await ctx.db.query("sessions").collect()).length,
    bookings: (await ctx.db.query("bookings").collect()).length,
  }));
}

test("admin ledger: sanitized fields include reason/mapping and filter by reason", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_guardrail_list";
  await seedAdmin(t, adminId);
  const unknownId = await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    error: "Unknown NeetoCal booking SID",
    bookingSid: "sid_unknown_admin",
  });
  await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "unmapped_host",
    error: "Unmapped NeetoCal host",
    bookingSid: "sid_unmapped_host_admin",
  });
  await seedEvent(t, {
    status: "processed",
    bookingSid: "sid_processed_admin",
  });

  const all = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, { limit: 10 });
  expect(all).toHaveLength(3);
  for (const row of all) {
    expect(row).not.toHaveProperty("rawPayload");
    expect(row).not.toHaveProperty("bodyHash");
    expect(row).not.toHaveProperty("mappedBy");
    expect(row).toHaveProperty("quarantineReasonCode");
    expect(row).toHaveProperty("mappingSessionId");
    expect(row).toHaveProperty("mappedAt");
    expect(row).toHaveProperty("mappingSource");
  }

  const reasonOnly = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, {
      quarantineReasonCode: "unknown_booking_sid",
      limit: 10,
    });
  expect(reasonOnly).toHaveLength(1);
  expect(reasonOnly[0]).toMatchObject({
    id: unknownId,
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    mappingSessionId: null,
    mappedAt: null,
    mappingSource: null,
  });

  const statusAndReason = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, {
      status: "quarantined",
      quarantineReasonCode: "unmapped_host",
      limit: 10,
    });
  expect(statusAndReason).toHaveLength(1);
  expect(statusAndReason[0]?.quarantineReasonCode).toBe("unmapped_host");

  const statusOnly = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, {
      status: "quarantined",
      limit: 10,
    });
  expect(statusOnly).toHaveLength(2);
});

test("admin manual map: maps quarantined event to existing session with reason/audit and no creation", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_guardrail_map";
  await seedAdmin(t, adminId);
  const eventId = await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    error: "Unknown NeetoCal booking SID",
    bookingSid: "sid_quarantined_map",
  });
  const { sessionId } = await seedSession(t);
  const beforeSession = await t.run(async (ctx) => await ctx.db.get(sessionId));
  const beforeCounts = await counts(t);

  const result = await t
    .withIdentity({ subject: adminId })
    .mutation(api.neetocal.manualMapWebhookEventForAdmin, {
      id: eventId,
      sessionId,
      reason: "Synthetic admin verified existing session match",
    });
  expect(result).toMatchObject({
    mapped: true,
    id: eventId,
    mappingSessionId: sessionId,
  });

  const row = await t.run(async (ctx) => await ctx.db.get(eventId));
  expect(row).toMatchObject({
    status: "processed",
    mappingSessionId: sessionId,
    mappedBy: adminId,
    quarantineReasonCode: "unknown_booking_sid",
  });
  expect(row?.error).toBeUndefined();
  expect(row?.mappedAt).toBeTypeOf("number");
  expect(row?.processedAt).toBeTypeOf("number");

  const audit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) =>
        q.eq("action", "neetocal_webhook_manual_map")
      )
      .first();
  });
  expect(audit).toMatchObject({
    actorId: adminId,
    actorRole: "admin",
    action: "neetocal_webhook_manual_map",
    targetType: "neetocalWebhookEvent",
    targetId: eventId,
    details: "Synthetic admin verified existing session match",
    metadata: {
      previousStatus: "quarantined",
      quarantineReasonCode: "unknown_booking_sid",
      mappingSessionId: sessionId,
    },
  });

  expect(await t.run(async (ctx) => await ctx.db.get(sessionId))).toEqual(
    beforeSession
  );
  expect(await counts(t)).toEqual(beforeCounts);

  const listed = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, { limit: 10 });
  expect(listed[0]).toMatchObject({
    status: "processed",
    mappingSessionId: sessionId,
    mappingSource: "admin_manual",
    quarantineReasonCode: "unknown_booking_sid",
  });
  expect(listed[0]).not.toHaveProperty("rawPayload");
  expect(listed[0]).not.toHaveProperty("bodyHash");
});

test("admin manual map: rejects missing reason, non-existing/deleted/conflicting session, non-quarantined, duplicate", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_guardrail_map_reject";
  await seedAdmin(t, adminId);
  const quarantinedId = await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    bookingSid: "sid_event_map",
  });
  const processedId = await seedEvent(t, {
    status: "processed",
    bookingSid: "sid_processed_map",
  });
  const { sessionId } = await seedSession(t);
  const deletedSession = await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      email: "instructor-deleted@example.test",
    });
    const deletedId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "student_deleted",
      scheduledAt: T0 + 6 * HOUR,
      status: "scheduled",
      recordingConsent: false,
    });
    await ctx.db.delete(deletedId);
    return deletedId;
  });
  const differentSidSession = await seedSession(t, {
    bookingSid: "sid_other_session",
  });

  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      { id: quarantinedId, sessionId, reason: "   " }
    )
  ).rejects.toThrow(/reason is required/i);

  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      { id: quarantinedId, sessionId: deletedSession, reason: "Synthetic" }
    )
  ).rejects.toThrow(/Existing session not found/);

  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      {
        id: quarantinedId,
        sessionId: differentSidSession.sessionId,
        reason: "Synthetic",
      }
    )
  ).rejects.toThrow(/different NeetoCal booking SID/);

  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      { id: processedId, sessionId, reason: "Synthetic" }
    )
  ).rejects.toThrow(/Only quarantined events/);

  await t.withIdentity({ subject: adminId }).mutation(
    api.neetocal.manualMapWebhookEventForAdmin,
    { id: quarantinedId, sessionId, reason: "Synthetic first map" }
  );
  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      { id: quarantinedId, sessionId, reason: "Synthetic duplicate map" }
    )
  ).rejects.toThrow(/Only quarantined events/);

  const nonexistentSession = await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      email: "instructor-never@example.test",
    });
    const missingId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "student_missing",
      scheduledAt: T0 + 8 * HOUR,
      status: "scheduled",
      recordingConsent: false,
    });
    await ctx.db.delete(missingId);
    return missingId;
  });
  const secondQuarantine = await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "missing_correlation",
    bookingSid: "sid_second_map",
  });
  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      {
        id: secondQuarantine,
        sessionId: nonexistentSession,
        reason: "Synthetic missing session",
      }
    )
  ).rejects.toThrow(/Existing session not found/);
});

test("admin manual map: rejects non-admin and unauthenticated callers", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_guardrail_auth";
  await seedAdmin(t, adminId);
  const studentId = "user_student_guardrail_auth";
  await seedStudent(t, studentId);
  const eventId = await seedEvent(t, {
    status: "quarantined",
    quarantineReasonCode: "unknown_booking_sid",
    bookingSid: "sid_auth",
  });
  const { sessionId } = await seedSession(t);

  await expect(
    t.withIdentity({ subject: studentId }).mutation(
      api.neetocal.manualMapWebhookEventForAdmin,
      { id: eventId, sessionId, reason: "Synthetic" }
    )
  ).rejects.toThrow("Forbidden");

  await expect(
    t.mutation(api.neetocal.manualMapWebhookEventForAdmin, {
      id: eventId,
      sessionId,
      reason: "Synthetic",
    })
  ).rejects.toThrow("Unauthorized");
});

test("admin requeue: only quarantined/failed -> received with audit reason metadata", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_guardrail_requeue";
  await seedAdmin(t, adminId);
  const failedId = await seedEvent(t, {
    status: "failed",
    quarantineReasonCode: "internal_error",
    error: "internal_error",
    bookingSid: "sid_failed_requeue",
  });

  const result = await t
    .withIdentity({ subject: adminId })
    .mutation(api.neetocal.requeueWebhookEventForAdmin, {
      id: failedId,
      note: "Synthetic operator retry",
    });
  expect(result).toMatchObject({ requeued: true, id: failedId });
  const row = await t.run(async (ctx) => await ctx.db.get(failedId));
  expect(row).toMatchObject({ status: "received" });
  expect(row?.quarantineReasonCode).toBeUndefined();
  expect(row?.error).toBeUndefined();
  expect(row?.mappingSessionId).toBeUndefined();
  expect(row?.mappedAt).toBeUndefined();
  expect(row?.processedAt).toBeUndefined();

  const audit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) =>
        q.eq("action", "neetocal_webhook_requeue")
      )
      .first();
  });
  expect(audit).toMatchObject({
    actorId: adminId,
    targetType: "neetocalWebhookEvent",
    targetId: failedId,
    metadata: {
      previousStatus: "failed",
      quarantineReasonCode: "internal_error",
      type: "create",
    },
  });
  expect((await counts(t)).sessions).toBe(0);
});
