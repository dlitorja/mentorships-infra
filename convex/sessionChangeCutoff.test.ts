/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const HOUR = 60 * 60 * 1000;

async function seed(
  t: ReturnType<typeof convexTest>,
  scheduledAt: number
): Promise<{ instructorId: string; sessionId: string }> {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      userId: "user_instructor_cutoff",
      email: "instructor@example.com",
      name: "Cutoff Instructor",
      slug: "cutoff-instructor",
    } as never);
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId: "user_student_cutoff",
      scheduledAt,
      status: "scheduled",
      recordingConsent: true,
    } as never);
    return { instructorId: String(instructorId), sessionId: String(sessionId) };
  });
}

function instructorClient(t: ReturnType<typeof convexTest>) {
  return t.withIdentity({ subject: "user_instructor_cutoff" });
}

test("rescheduleSession allows >12h before start and writes sanitized allowed audit", async () => {
  const t = convexTest(schema, modules);
  const now = Date.now();
  const scheduledAt = now + 13 * HOUR;
  const newScheduledAt = now + 26 * HOUR;
  const seeded = await seed(t, scheduledAt);

  const result = await instructorClient(t).mutation(api.sessions.rescheduleSession, {
    id: seeded.sessionId as never,
    newScheduledAt,
  });
  expect(result).toMatchObject({ scheduledAt: newScheduledAt });
  const row = await t.run(async (ctx) => await ctx.db.get(seeded.sessionId as never));
  expect(row?.scheduledAt).toBe(newScheduledAt);

  const audit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "session_reschedule_allowed"))
      .first();
  });
  expect(audit).toMatchObject({
    actorId: "user_instructor_cutoff",
    actorRole: "instructor",
    action: "session_reschedule_allowed",
    targetType: "session",
    targetId: seeded.sessionId,
  });
  expect(audit?.metadata).toMatchObject({
    action: "reschedule",
    allowed: true,
    source: "mutation",
    scheduledAt,
    newScheduledAt,
  });
  expect(JSON.stringify(audit?.metadata ?? {})).not.toMatch(
    /email|student|instructor@|name/i
  );
});

test("rescheduleSession blocks inside 12h without patching or losing audit", async () => {
  const t = convexTest(schema, modules);
  const scheduledAt = Date.now() + 11 * HOUR;
  const seeded = await seed(t, scheduledAt);
  const newScheduledAt = Date.now() + 30 * HOUR;

  const first = await instructorClient(t).mutation(api.sessions.rescheduleSession, {
    id: seeded.sessionId as never,
    newScheduledAt,
  });
  expect(first).toMatchObject({
    ok: false,
    allowed: false,
    action: "reschedule",
    code: "SESSION_CHANGE_CUTOFF",
  });
  expect(first).toMatchObject({
    message:
      "Changes are not allowed within 12 hours of the session start time. Please contact your instructor or administrator.",
  });

  // Second call remains blocked/idempotent; no session patch, no duplicate mutation.
  const second = await instructorClient(t).mutation(api.sessions.rescheduleSession, {
    id: seeded.sessionId as never,
    newScheduledAt: Date.now() + 31 * HOUR,
  });
  expect(second).toMatchObject({ ok: false, code: "SESSION_CHANGE_CUTOFF" });

  const row = await t.run(async (ctx) => await ctx.db.get(seeded.sessionId as never));
  expect(row?.scheduledAt).toBe(scheduledAt);

  const audits = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "session_reschedule_blocked"))
      .collect();
  });
  expect(audits).toHaveLength(2);
  expect(audits[0]).toMatchObject({
    actorId: "user_instructor_cutoff",
    actorRole: "instructor",
    action: "session_reschedule_blocked",
    targetType: "session",
    targetId: seeded.sessionId,
  });
  expect(audits[0]?.metadata).toMatchObject({
    action: "reschedule",
    allowed: false,
    code: "SESSION_CHANGE_CUTOFF",
    reason: "12h_cutoff",
    source: "mutation",
    scheduledAt,
    previousScheduledAt: scheduledAt,
  });
  expect(audits[0]?.metadata).not.toHaveProperty("email");
  expect(audits[0]?.metadata).not.toHaveProperty("studentEmail");
});

test("cancelSession allows >12h and blocks inside 12h without changing status", async () => {
  const t = convexTest(schema, modules);
  const farScheduledAt = Date.now() + 13 * HOUR;
  const far = await seed(t, farScheduledAt);

  const allowed = await instructorClient(t).mutation(api.sessions.cancelSession, {
    id: far.sessionId as never,
    reason: "test cleanup",
  });
  expect(allowed).toMatchObject({ status: "canceled" });
  const farRow = await t.run(async (ctx) => await ctx.db.get(far.sessionId as never));
  expect(farRow?.status).toBe("canceled");
  expect(typeof farRow?.canceledAt).toBe("number");

  const allowedAudit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "session_cancel_allowed"))
      .first();
  });
  expect(allowedAudit?.metadata).toMatchObject({
    action: "cancel",
    allowed: true,
    cancelReasonProvided: true,
  });
  expect(JSON.stringify(allowedAudit?.metadata ?? {})).not.toContain("test cleanup");

  const nearScheduledAt = Date.now() + 11 * HOUR;
  const near = await seed(t, nearScheduledAt);
  const blocked = await instructorClient(t).mutation(api.sessions.cancelSession, {
    id: near.sessionId as never,
    reason: "should not be stored",
  });
  expect(blocked).toMatchObject({
    ok: false,
    allowed: false,
    action: "cancel",
    code: "SESSION_CHANGE_CUTOFF",
  });
  const nearRow = await t.run(async (ctx) => await ctx.db.get(near.sessionId as never));
  expect(nearRow?.status).toBe("scheduled");
  expect(nearRow?.canceledAt).toBeUndefined();
  expect(nearRow?.cancelReason).toBeUndefined();
  const blockedAudit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "session_cancel_blocked"))
      .first();
  });
  expect(blockedAudit?.metadata).toMatchObject({
    action: "cancel",
    allowed: false,
    code: "SESSION_CHANGE_CUTOFF",
    cancelReasonProvided: true,
  });
});

test("cutoff authorization still rejects a different instructor before cutoff evaluation", async () => {
  const t = convexTest(schema, modules);
  const seeded = await seed(t, Date.now() + 11 * HOUR);
  await expect(
    t
      .withIdentity({ subject: "user_other_instructor" })
      .mutation(api.sessions.rescheduleSession, {
        id: seeded.sessionId as never,
        newScheduledAt: Date.now() + 24 * HOUR,
      })
  ).rejects.toThrow(/Forbidden/);
  const audits = await t.run(async (ctx) =>
    ctx.db.query("auditLogs").collect()
  );
  expect(audits).toHaveLength(0);
});

test("updateSession blocks student reschedule/cancel inside 12h and audits without patching", async () => {
  const t = convexTest(schema, modules);
  const scheduledAt = Date.now() + 11 * HOUR;
  const seeded = await seed(t, scheduledAt);
  const newScheduledAt = Date.now() + 30 * HOUR;

  const blockedReschedule = await t
    .withIdentity({ subject: "user_student_cutoff" })
    .mutation(api.sessions.updateSession, {
      id: seeded.sessionId as never,
      scheduledAt: newScheduledAt,
    });
  expect(blockedReschedule).toMatchObject({
    ok: false,
    allowed: false,
    action: "reschedule",
    code: "SESSION_CHANGE_CUTOFF",
  });

  const blockedCancel = await t
    .withIdentity({ subject: "user_student_cutoff" })
    .mutation(api.sessions.updateSession, {
      id: seeded.sessionId as never,
      status: "canceled",
      canceledAt: Date.now(),
    });
  expect(blockedCancel).toMatchObject({
    ok: false,
    allowed: false,
    action: "cancel",
    code: "SESSION_CHANGE_CUTOFF",
  });

  const row = await t.run(async (ctx) => await ctx.db.get(seeded.sessionId as never));
  expect(row?.scheduledAt).toBe(scheduledAt);
  expect(row?.status).toBe("scheduled");
  expect(row?.canceledAt).toBeUndefined();

  const audits = await t.run(async (ctx) =>
    ctx.db.query("auditLogs").collect()
  );
  expect(audits).toHaveLength(2);
  expect(audits.map((a) => a.action).sort()).toEqual([
    "session_cancel_blocked",
    "session_reschedule_blocked",
  ]);
  for (const audit of audits) {
    expect(audit.actorRole).toBe("student");
    expect(audit.metadata).toMatchObject({ via: "update_session", allowed: false });
  }
});

test("updateSession allows schedule/status writes outside 12h and keeps non-schedule updates working", async () => {
  const t = convexTest(schema, modules);
  const farScheduledAt = Date.now() + 13 * HOUR;
  const far = await seed(t, farScheduledAt);
  const newScheduledAt = Date.now() + 26 * HOUR;

  const updated = await instructorClient(t).mutation(api.sessions.updateSession, {
    id: far.sessionId as never,
    scheduledAt: newScheduledAt,
  });
  expect(updated).toMatchObject({ scheduledAt: newScheduledAt });

  const canceled = await instructorClient(t).mutation(api.sessions.updateSession, {
    id: far.sessionId as never,
    status: "canceled",
    canceledAt: Date.now(),
  });
  expect(canceled).toMatchObject({ status: "canceled" });

  const near = await seed(t, Date.now() + 11 * HOUR);
  const notes = await instructorClient(t).mutation(api.sessions.updateSession, {
    id: near.sessionId as never,
    notes: "schedule-neutral note",
  });
  expect(notes).toMatchObject({ notes: "schedule-neutral note" });

  const audits = await t.run(async (ctx) =>
    ctx.db.query("auditLogs").collect()
  );
  expect(audits.map((a) => a.action).sort()).toEqual([
    "session_cancel_allowed",
    "session_reschedule_allowed",
  ]);
});
