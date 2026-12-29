/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seedAdmin(t: ReturnType<typeof convexTest>, subject: string) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: `${subject}@example.com`,
      role: "admin",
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
    error: string;
  }> = {}
) {
  return await t.mutation(internal.neetocal.recordWebhookEvent, {
    providerEventId: overrides.providerEventId ?? "evt_admin_1",
    bodyHash: overrides.bodyHash ?? "hash_admin_1",
    type: overrides.type ?? "booking_confirmed",
    bookingSid: overrides.bookingSid ?? "bk_admin_1",
    receivedAt: 1_700_000_000_000,
    signatureValid: true,
    rawPayload: JSON.stringify({ email: "student@example.com" }),
  }).then(async (recorded) => {
    if (overrides.status && overrides.status !== "received") {
      await t.mutation(internal.neetocal.markWebhookEvent, {
        id: recorded.id,
        status: overrides.status,
        error: overrides.error,
      });
    }
    return recorded.id;
  });
}

test("listWebhookEventsForAdmin: returns sanitized rows for an admin", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_ledger";
  await seedAdmin(t, adminId);
  await seedEvent(t);

  const rows = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, { limit: 10 });

  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    type: "booking_confirmed",
    bookingSid: "bk_admin_1",
    status: "received",
  });
  expect(rows[0]).not.toHaveProperty("rawPayload");
  expect(rows[0]).not.toHaveProperty("bodyHash");
});

test("listWebhookEventsForAdmin: filters by status", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_filter";
  await seedAdmin(t, adminId);
  await seedEvent(t, {
    providerEventId: "evt_q",
    bodyHash: "hash_q",
    status: "quarantined",
    error: "unknown booking",
  });
  await seedEvent(t, {
    providerEventId: "evt_p",
    bodyHash: "hash_p",
    status: "processed",
  });

  const quarantined = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listWebhookEventsForAdmin, {
      status: "quarantined",
      limit: 10,
    });

  expect(quarantined).toHaveLength(1);
  expect(quarantined[0]?.status).toBe("quarantined");
});

test("listWebhookEventsForAdmin: rejects a non-admin", async () => {
  const t = convexTest(schema, modules);
  const studentId = "user_student_ledger";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: studentId,
      clerkId: studentId,
      email: "student@example.com",
      role: "student",
    });
  });
  await seedEvent(t);

  await expect(
    t
      .withIdentity({ subject: studentId })
      .query(api.neetocal.listWebhookEventsForAdmin, { limit: 10 })
  ).rejects.toThrow("Forbidden");
});

test("listInstructorSyncStatusForAdmin: returns sanitized instructor sync fields", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_instructor_status";
  await seedAdmin(t, adminId);
  await t.run(async (ctx) => {
    await ctx.db.insert("instructors", {
      name: "Fixture Instructor",
      email: "fixture-instructor@example.com",
      timeZone: "Asia/Kolkata",
      workingHours: { 1: [{ start: "09:00", end: "17:00" }] },
      blockedDateRanges: [{ start: "2026-12-24", end: "2026-12-24" }],
      bufferMinutesBetweenSessions: 15,
      minBookingLeadMinutes: 1440,
      maxBookingAdvanceDays: 60,
      googleRefreshToken: "never-return-this",
      neetoTeamMemberId: "tm_fixture_1",
      neetoMeetingSid: "mt_fixture_1",
      neetoAvailableCalendarCount: 0,
      neetoCalendarProvider: "google",
      neetoSyncState: "ready",
      neetoSyncedAt: 1_700_000_000_000,
    });
    await ctx.db.insert("instructors", {
      name: "Soft Deleted",
      email: "deleted@example.com",
      deletedAt: 1_700_000_000_001,
      neetoSyncState: "ready",
    });
  });

  const result = await t
    .withIdentity({ subject: adminId })
    .query(api.neetocal.listInstructorSyncStatusForAdmin, { limit: 10 });

  expect(result.capped).toBe(false);
  expect(result.instructors).toHaveLength(1);
  expect(result.instructors[0]).toMatchObject({
    name: "Fixture Instructor",
    email: "fixture-instructor@example.com",
    timeZone: "Asia/Kolkata",
    hasWorkingHours: true,
    blockedDateRangeCount: 1,
    neetoTeamMemberId: "tm_fixture_1",
    neetoMeetingSid: "mt_fixture_1",
    neetoAvailableCalendarCount: 0,
    neetoCalendarProvider: "google",
    neetoSyncState: "ready",
    neetoSyncedAt: 1_700_000_000_000,
  });
  expect(result.instructors[0]).not.toHaveProperty("googleRefreshToken");
  expect(result.instructors[0]).not.toHaveProperty("workingHours");
});

test("listInstructorSyncStatusForAdmin: rejects a non-admin", async () => {
  const t = convexTest(schema, modules);
  const studentId = "user_student_instructor_status";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: studentId,
      clerkId: studentId,
      email: "student@example.com",
      role: "student",
    });
  });

  await expect(
    t
      .withIdentity({ subject: studentId })
      .query(api.neetocal.listInstructorSyncStatusForAdmin, { limit: 10 })
  ).rejects.toThrow("Forbidden");
});

test("requeueWebhookEventForAdmin: quarantined -> received + audit", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_requeue";
  await seedAdmin(t, adminId);
  const eventId = await seedEvent(t, {
    providerEventId: "evt_requeue",
    bodyHash: "hash_requeue",
    status: "quarantined",
    error: "unknown booking sid",
  });

  const result = await t
    .withIdentity({ subject: adminId })
    .mutation(api.neetocal.requeueWebhookEventForAdmin, {
      id: eventId,
      note: "Investigated",
    });
  expect(result).toMatchObject({ requeued: true, id: eventId });

  const row = await t.run(async (ctx) => await ctx.db.get(eventId));
  expect(row?.status).toBe("received");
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
    targetId: eventId,
  });
});

test("requeueWebhookEventForAdmin: refuses a processed event", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_requeue_processed";
  await seedAdmin(t, adminId);
  const eventId = await seedEvent(t, {
    providerEventId: "evt_processed",
    bodyHash: "hash_processed",
    status: "processed",
  });

  await expect(
    t
      .withIdentity({ subject: adminId })
      .mutation(api.neetocal.requeueWebhookEventForAdmin, { id: eventId })
  ).rejects.toThrow(/Only quarantined or failed/i);
});
