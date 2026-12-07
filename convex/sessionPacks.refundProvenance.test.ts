/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import migrationsTest from "@convex-dev/migrations/test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const ADMIN_ID = "user_admin_refund_provenance";
const INSTRUCTOR_ID = "user_instructor_refund_provenance";
const STUDENT_ID = "user_student_refund_provenance";

/**
 * Seed an admin, an instructor with one group product (4 sessions) and a
 * legacy pack that does not record `productId` / `mentorshipType` — the
 * shape written before native payments started storing them.
 *
 * `remainingSessions > totalSessions` models a pack the old admin "Sessions
 * +" control left over capacity.
 */
async function seed(
  t: ReturnType<typeof convexTest>,
  counts: { totalSessions: number; remainingSessions: number },
): Promise<{
  instructorId: Id<"instructors">;
  productId: Id<"products">;
  sessionPackId: Id<"sessionPacks">;
}> {
  return await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: ADMIN_ID,
      clerkId: ADMIN_ID,
      email: "admin-refund-provenance@example.com",
      role: "admin",
    });

    const instructorId = await ctx.db.insert("instructors", {
      userId: INSTRUCTOR_ID,
      email: "instructor-refund-provenance@example.com",
      name: "Provenance Instructor",
      slug: "provenance-instructor",
      isActive: true,
      oneOnOneInventory: 3,
      groupInventory: 0,
      maxActiveStudents: 10,
    });

    const productId = await ctx.db.insert("products", {
      instructorId,
      title: "Group 4-pack",
      price: "100.00",
      currency: "usd",
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "group",
      active: true,
    });

    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: STUDENT_ID,
      instructorId,
      totalSessions: counts.totalSessions,
      remainingSessions: counts.remainingSessions,
      purchasedAt: Date.now(),
      status: "active",
    });

    return { instructorId, productId, sessionPackId };
  });
}

test("admin increment records the purchased product before growing the pack", async () => {
  const t = convexTest(schema, modules);
  const { productId, sessionPackId } = await seed(t, {
    totalSessions: 4,
    remainingSessions: 4,
  });

  await t
    .withIdentity({ subject: ADMIN_ID })
    .mutation(api.admin.incrementRemainingSessions, { sessionPackId });

  const pack = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  expect(pack?.remainingSessions).toBe(5);
  expect(pack?.totalSessions).toBe(5);
  // The size match (4 === product.sessionsPerPack) must be captured before
  // totalSessions becomes 5, otherwise a later refund cannot resolve the
  // product and falls back to one-on-one inventory.
  expect(pack?.productId).toBe(productId);
  expect(pack?.mentorshipType).toBe("group");
});

test("instructor addSessionsToPack records the purchased product before growing the pack", async () => {
  const t = convexTest(schema, modules);
  const { productId, sessionPackId } = await seed(t, {
    totalSessions: 4,
    remainingSessions: 4,
  });

  await t
    .withIdentity({ subject: INSTRUCTOR_ID })
    .mutation(api.sessionPacks.addSessionsToPack, { id: sessionPackId, amount: 1 });

  const pack = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  expect(pack?.totalSessions).toBe(5);
  expect(pack?.productId).toBe(productId);
  expect(pack?.mentorshipType).toBe("group");
});

test("a pack that already records its type is not re-resolved", async () => {
  const t = convexTest(schema, modules);
  const { sessionPackId } = await seed(t, {
    totalSessions: 4,
    remainingSessions: 4,
  });

  // Store an explicit one-on-one provenance even though the only product is
  // group. Growth must preserve what the pack recorded, not overwrite it
  // from the size match.
  await t.run(async (ctx) => {
    await ctx.db.patch(sessionPackId, { mentorshipType: "oneOnOne" });
  });

  await t
    .withIdentity({ subject: ADMIN_ID })
    .mutation(api.admin.incrementRemainingSessions, { sessionPackId });

  const pack = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  expect(pack?.mentorshipType).toBe("oneOnOne");
});

test("repairSessionPackOverCapacity backfills the purchased product while repairing", async () => {
  const t = convexTest(schema, modules);
  migrationsTest.register(t);
  const { productId, sessionPackId } = await seed(t, {
    totalSessions: 4,
    remainingSessions: 5,
  });

  await t.mutation(internal.migrations.runRepairSessionPackOverCapacity, {});

  const repaired = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  expect(repaired?.totalSessions).toBe(5);
  expect(repaired?.remainingSessions).toBe(5);
  // Resolved from the pre-repair size (4) and kept on the pack, so a refund
  // after the repair still restores group inventory.
  expect(repaired?.productId).toBe(productId);
  expect(repaired?.mentorshipType).toBe("group");
});
