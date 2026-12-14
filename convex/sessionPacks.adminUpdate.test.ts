/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";

const modules = import.meta.glob("./**/*.ts");

async function seedPack(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    status: "active" | "depleted" | "expired" | "refunded";
    expiresAt: number;
    totalSessions: number;
    remainingSessions: number;
  }> = {}
) {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      name: "Instructor",
      email: "instructor@example.com",
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "user_student",
      instructorId,
      totalSessions: overrides.totalSessions ?? 4,
      remainingSessions: overrides.remainingSessions ?? 2,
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

async function seedUserByClerkId(
  t: ReturnType<typeof convexTest>,
  userId: string,
  clerkId: string,
  role: "admin" | "student" | "instructor"
) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId,
      clerkId,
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
      expectedExpiresAt: Date.UTC(2026, 11, 4),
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
      expectedExpiresAt: Date.UTC(2026, 11, 4),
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
      expectedExpiresAt: Date.UTC(2026, 11, 4),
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
      expectedExpiresAt: Date.UTC(2026, 11, 4),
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
      expectedExpiresAt: Date.UTC(2026, 11, 4),
      reason: "Do not edit refunds",
    })
  ).rejects.toThrow(/refunded/i);
});

test("adminUpdatePackDetails: a date-only edit preserves expired status", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_expired_date";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t, { status: "expired" });

  const updated = await t
    .withIdentity({ subject: adminId })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: Date.UTC(2027, 0, 15),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      expectedExpiresAt: Date.UTC(2026, 11, 4),
      reason: "Extend the access-review date",
    });

  expect(updated?.expiresAt).toBe(Date.UTC(2027, 0, 15));
  expect(updated?.status).toBe("expired");
});

test("adminUpdatePackDetails: a date-only edit preserves depleted status", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_depleted_date";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t, {
    status: "depleted",
    remainingSessions: 0,
  });

  const updated = await t
    .withIdentity({ subject: adminId })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 0,
      expiresAt: Date.UTC(2027, 0, 15),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 0,
      expectedExpiresAt: Date.UTC(2026, 11, 4),
      reason: "Extend the access-review date",
    });

  expect(updated?.expiresAt).toBe(Date.UTC(2027, 0, 15));
  expect(updated?.status).toBe("depleted");
});

test("adminUpdatePackDetails: expiresAt participates in optimistic concurrency", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_expires_conflict";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t);

  await expect(
    t.withIdentity({ subject: adminId }).mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: Date.UTC(2027, 0, 15),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      expectedExpiresAt: Date.UTC(2026, 10, 1),
      reason: "Stale date",
    })
  ).rejects.toThrow(/changed before/i);
});

test("adminUpdatePackDetails: admin gate matches a linked row by clerkId", async () => {
  const t = convexTest(schema, modules);
  const internalUserId = "user_internal_row";
  const clerkSubject = "user_clerk_admin_subject";
  await seedUserByClerkId(t, internalUserId, clerkSubject, "admin");
  const packId = await seedPack(t);

  const updated = await t
    .withIdentity({ subject: clerkSubject })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 4,
      remainingSessions: 2,
      expiresAt: Date.UTC(2027, 0, 15),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      expectedExpiresAt: Date.UTC(2026, 11, 4),
      reason: "Clerk-linked admin edit",
    });

  expect(updated?.expiresAt).toBe(Date.UTC(2027, 0, 15));
});

test("adminUpdatePackDetails: persists product provenance before changing the size", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_product_fields";
  await seedUser(t, adminId, "admin");

  const { packId, productId } = await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      name: "Product Instructor",
      email: "product-instructor@example.com",
    });
    // Exactly one product at the pack's current size, so the legacy
    // size fallback resolves it before the edit.
    const productId = await ctx.db.insert("products", {
      instructorId: String(instructorId),
      title: "Group 4-pack",
      price: "100.00",
      currency: "usd",
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "group",
      active: true,
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "user_student",
      instructorId,
      totalSessions: 4,
      remainingSessions: 2,
      purchasedAt: Date.now(),
      status: "active",
      expiresAt: Date.UTC(2026, 11, 4),
    });
    return { packId, productId };
  });

  await t
    .withIdentity({ subject: adminId })
    .mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId,
      totalSessions: 5,
      remainingSessions: 2,
      expiresAt: Date.UTC(2026, 11, 4),
      expectedTotalSessions: 4,
      expectedRemainingSessions: 2,
      expectedExpiresAt: Date.UTC(2026, 11, 4),
      reason: "Admin added a session",
    });

  const pack = await t.run(async (ctx) => await ctx.db.get(packId));
  expect(pack?.productId).toBe(productId);
  expect(pack?.mentorshipType).toBe("group");
});

test("adminUpdatePackDetails: rejects reactivating a pack whose seat was released", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_admin_released_seat";
  await seedUser(t, adminId, "admin");
  const packId = await seedPack(t, { status: "expired", remainingSessions: 2 });

  await t.run(async (ctx) => {
    const pack = await ctx.db.get(packId);
    await ctx.db.insert("seatReservations", {
      instructorId: pack!.instructorId,
      userId: pack!.userId,
      sessionPackId: packId,
      seatExpiresAt: Date.now(),
      status: "released",
    });
  });

  await expect(
    t
      .withIdentity({ subject: adminId })
      .mutation(api.sessionPacks.adminUpdatePackDetails, {
        id: packId,
        totalSessions: 6,
        remainingSessions: 4,
        expiresAt: Date.UTC(2026, 11, 4),
        expectedTotalSessions: 4,
        expectedRemainingSessions: 2,
        expectedExpiresAt: Date.UTC(2026, 11, 4),
        reason: "Try to reopen",
      })
  ).rejects.toThrow(/seat was released/i);
});
