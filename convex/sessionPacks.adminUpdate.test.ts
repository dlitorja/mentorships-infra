/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";

const modules = import.meta.glob("./**/*.ts");

async function seedPack(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{ status: "active" | "depleted" | "expired" | "refunded"; expiresAt: number }> = {}
) {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      name: "Instructor",
      email: "instructor@example.com",
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "user_student",
      instructorId,
      totalSessions: 4,
      remainingSessions: 2,
      purchasedAt: Date.now(),
      status: overrides.status ?? "active",
      expiresAt: overrides.expiresAt ?? Date.UTC(2026, 11, 4),
    });
    return packId;
  });
}

async function seedUser(
  t: ReturnType<typeof convexTest>,
  userId: string,
  role: "admin" | "student" | "instructor"
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId,
      clerkId: userId,
      email: `${userId}@example.com`,
      role,
    });
  });
}

test("adminUpdatePackDetails: admin edits counts and access-review date + audit", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_edit";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t);

  const updated = await t
    .withIdentity({ subject: adminId })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 6,
      remainingSessions: 5,
      expiresAt: Date.UTC(2026, 11, 4),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      reason: "Student requested an extension",
    });

  expect(updated).toMatchObject({
    totalSessions: 6,
    remainingSessions: 5,
    expiresAt: Date.UTC(2026, 11, 4),
  });

  const audit = await t.run(async (ctx) => {
    return await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "admin_update_session_pack"))
      .first();
  });
  expect(audit).toMatchObject({
    actorId: adminId,
    actorRole: "admin",
    targetType: "sessionPack",
    targetId: packId,
  });
  expect(audit?.metadata?.reason).toBe("Student requested an extension");
});

test("adminUpdatePackDetails: clearing the date removes expiresAt", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_clear_date";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t);

  const updated = await t
    .withIdentity({ subject: adminId })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: null,
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      reason: "Remove access review date",
    });

  expect(updated?.expiresAt).toBeUndefined();
});

test("adminUpdatePackDetails: non-admin is rejected", async () => {
  const t = convexTest(schema, modules);
  const studentId = "user_student_actor";
  await seedUser(t, studentId, "student");
  const packId = await seedPack(t);

  await expect(
    t.withIdentity({ subject: studentId }).mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 6,
      remainingSessions: 5,
      expiresAt: null,
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      reason: "Should fail",
    })
  ).rejects.toThrow("Forbidden");
});

test("adminUpdatePackDetails: optimistic concurrency rejects a stale edit", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_stale";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t);

  await expect(
    t.withIdentity({ subject: adminId }).mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 6,
      remainingSessions: 5,
      expiresAt: null,
      expectedTotalSessions: 4,
      expectedRemainingSessions: 1,
      reason: "Stale dialog",
    })
  ).rejects.toThrow(/changed before/i);
});

test("adminUpdatePackDetails: refunded packs cannot be edited", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_refunded";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t, { status: "refunded" });

  await expect(
    t.withIdentity({ subject: adminId }).mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: null,
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      reason: "Do not edit refunds",
    })
  ).rejects.toThrow(/refunded/i);
});
