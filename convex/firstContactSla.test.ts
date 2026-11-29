/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seed(t: ReturnType<typeof convexTest>) {
  let out: {
    workspaceId: Id<"workspaces">;
    followUpId: Id<"firstContactFollowUps">;
  } | null = null;

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      email: "admin@example.com",
      clerkId: "user_admin",
      role: "admin",
    });
    await ctx.db.insert("users", {
      userId: "user_instructor",
      email: "instructor@example.com",
      clerkId: "user_instructor",
      role: "instructor",
      firstName: "Ivy",
      lastName: "Instructor",
    });
    await ctx.db.insert("users", {
      userId: "user_student",
      email: "student@example.com",
      clerkId: "user_student",
      role: "student",
      firstName: "Sam",
      lastName: "Student",
    });

    const instructorId = await ctx.db.insert("instructors", {
      name: "Ivy Instructor",
      slug: "ivy-instructor",
      email: "instructor@example.com",
      userId: "user_instructor",
      isActive: true,
      isNew: false,
      oneOnOneInventory: 3,
      groupInventory: 0,
    });

    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Mentorship Workspace",
      ownerId: "user_student",
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });

    const followUpId = await ctx.db.insert("firstContactFollowUps", {
      workspaceId,
      instructorUserId: "user_instructor",
      instructorEmail: "instructor@example.com",
      studentUserId: "user_student",
      instructorName: "Ivy Instructor",
      studentName: "Sam Student",
      kickoffAt: Date.now() - 72 * 60 * 60 * 1000,
      status: "open",
    });

    out = { workspaceId, followUpId };
  });

  if (!out) throw new Error("seed failed");
  return out;
}

test("kickoff seeds a first-contact follow-up for the workspace", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.run(async (ctx) => ctx.db.delete(s.followUpId));

  await t.mutation(internal.workspaces.postOnboardingKickoff, {
    mentorshipWorkspaceId: s.workspaceId,
    instructorName: "Ivy Instructor",
    sessions: 4,
  });

  const rows = await t.run(async (ctx) =>
    ctx.db.query("firstContactFollowUps").collect()
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.studentName).toBe("Sam Student");
  expect(rows[0]?.instructorUserId).toBe("user_instructor");
  expect(rows[0]?.status).toBe("open");
});

test("nudge and escalation stamps are recorded", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.mutation(internal.firstContactSla.markNudged, {
    followUpId: s.followUpId,
  });
  await t.mutation(internal.firstContactSla.markEscalated, {
    followUpId: s.followUpId,
  });

  const row = await t.run(async (ctx) => ctx.db.get(s.followUpId));
  expect(row?.nudgedAt).toBeTypeOf("number");
  expect(row?.escalatedAt).toBeTypeOf("number");
  expect(row?.status).toBe("escalated");
});

test("the escalation message is posted once and names the instructor", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  const first = await t.mutation(
    internal.firstContactSla.postEscalationMessage,
    { workspaceId: s.workspaceId, instructorName: "Ivy Instructor" }
  );
  const second = await t.mutation(
    internal.firstContactSla.postEscalationMessage,
    { workspaceId: s.workspaceId, instructorName: "Ivy Instructor" }
  );

  expect(first.posted).toBe(true);
  expect(second.posted).toBe(false);

  const messages = await t.run(async (ctx) =>
    ctx.db
      .query("workspaceMessages")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", s.workspaceId))
      .collect()
  );
  expect(messages).toHaveLength(1);
  expect(messages[0]?.systemEventKind).toBe("first_contact_escalation");
  expect(messages[0]?.content).toContain("Ivy Instructor");
});

test("only staff can read the first-contact queue", async () => {
  const t = convexTest(schema, modules);
  await seed(t);

  const asAdmin = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.firstContactSla.listFirstContactQueue, {});
  expect(asAdmin).toHaveLength(0);

  await expect(
    t
      .withIdentity({ subject: "user_student" })
      .query(api.firstContactSla.listFirstContactQueue, {})
  ).rejects.toThrow(/Forbidden/);
});

test("a nudged open follow-up appears in the queue", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.mutation(internal.firstContactSla.markNudged, {
    followUpId: s.followUpId,
  });

  const rows = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.firstContactSla.listFirstContactQueue, {});

  expect(rows).toHaveLength(1);
  expect(rows[0]?.studentName).toBe("Sam Student");
  expect(rows[0]?.nudgedAt).toBeTypeOf("number");
});

test("an escalated follow-up stays in the admin queue", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.mutation(internal.firstContactSla.markNudged, {
    followUpId: s.followUpId,
  });
  await t.mutation(internal.firstContactSla.markEscalated, {
    followUpId: s.followUpId,
  });

  const rows = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.firstContactSla.listFirstContactQueue, {});

  expect(rows).toHaveLength(1);
  expect(rows[0]?.escalatedAt).toBeTypeOf("number");
});

test("a deleted newer message does not hide an earlier instructor reply", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("workspaceMessages", {
      workspaceId: s.workspaceId,
      userId: "user_instructor",
      type: "text",
      senderRole: "instructor",
      content: "Hello!",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const deleted = await ctx.db.insert("workspaceMessages", {
      workspaceId: s.workspaceId,
      userId: "user_instructor",
      type: "file",
      senderRole: "instructor",
      content: "deleted-file",
      deletedAt: Date.now(),
    });
    void deleted;
  });

  const state = await t.run(async (ctx) => {
    const row = await ctx.db.get(s.followUpId);
    return await t.query(internal.firstContactSla.getFollowUpState, {
      workspaceId: row!.workspaceId,
      kickoffAt: row!.kickoffAt,
    });
  });

  expect(state.instructorReplied).toBe(true);
});

test("escalated rows are re-checked", async () => {
  const t = convexTest(schema, modules);
  const s = await seed(t);

  await t.mutation(internal.firstContactSla.markEscalated, {
    followUpId: s.followUpId,
  });

  const rows = await t.query(
    internal.firstContactSla.listEscalatedToRecheck,
    {}
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?._id).toBe(s.followUpId);
});
