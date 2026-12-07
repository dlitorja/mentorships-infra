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

type Seeds = {
  /** Also create a one-on-one product with the same pack size. */
  oneOnOneSibling?: boolean;
  /** Attach a paid order + payment for this product (the purchase record). */
  purchaseProduct?: "group" | "oneOnOne";
};

/**
 * Seed an admin, an instructor with a group product (4 sessions) and a
 * legacy pack that does not record `productId` / `mentorshipType` — the
 * shape written before native payments started storing them.
 *
 * `remainingSessions > totalSessions` models a pack the old admin "Sessions
 * +" control left over capacity.
 */
async function seed(
  t: ReturnType<typeof convexTest>,
  counts: { totalSessions: number; remainingSessions: number },
  opts: Seeds = {},
): Promise<{
  instructorId: Id<"instructors">;
  productId: Id<"products">;
  oneOnOneProductId: Id<"products"> | null;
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

    const oneOnOneProductId = opts.oneOnOneSibling
      ? await ctx.db.insert("products", {
          instructorId,
          title: "One-on-one 4-pack",
          price: "120.00",
          currency: "usd",
          sessionsPerPack: 4,
          validityDays: 60,
          mentorshipType: "one-on-one",
          active: true,
        })
      : null;

    let paymentId: Id<"payments"> | undefined;
    if (opts.purchaseProduct) {
      const purchasedId =
        opts.purchaseProduct === "oneOnOne" ? oneOnOneProductId : productId;
      if (!purchasedId) {
        throw new Error("purchaseProduct requested but product was not created");
      }
      const orderId = await ctx.db.insert("orders", {
        userId: STUDENT_ID,
        status: "paid",
        provider: "stripe",
        totalAmount: "100.00",
        currency: "usd",
        productId: purchasedId,
      });
      paymentId = await ctx.db.insert("payments", {
        orderId,
        provider: "stripe",
        providerPaymentId: `pi_${STUDENT_ID}_${opts.purchaseProduct}`,
        amount: "100.00",
        currency: "usd",
        status: "completed",
      });
    }

    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: STUDENT_ID,
      instructorId,
      totalSessions: counts.totalSessions,
      remainingSessions: counts.remainingSessions,
      purchasedAt: Date.now(),
      status: "active",
      paymentId,
    });

    return { instructorId, productId, oneOnOneProductId, sessionPackId };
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

test("the purchase record wins when two products share the pack size", async () => {
  const t = convexTest(schema, modules);
  // The instructor sells a group and a one-on-one 4-pack. The order says the
  // student bought the one-on-one one, so growth must record that — not the
  // first active product of size 4.
  const { oneOnOneProductId, sessionPackId } = await seed(
    t,
    { totalSessions: 4, remainingSessions: 4 },
    { oneOnOneSibling: true, purchaseProduct: "oneOnOne" },
  );
  if (!oneOnOneProductId) throw new Error("one-on-one sibling not seeded");

  await t
    .withIdentity({ subject: ADMIN_ID })
    .mutation(api.admin.incrementRemainingSessions, { sessionPackId });

  const pack = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  expect(pack?.productId).toBe(oneOnOneProductId);
  expect(pack?.mentorshipType).toBe("oneOnOne");
});

test("an ambiguous size match with no purchase record is left unset", async () => {
  const t = convexTest(schema, modules);
  const { sessionPackId } = await seed(
    t,
    { totalSessions: 4, remainingSessions: 4 },
    { oneOnOneSibling: true },
  );

  await t
    .withIdentity({ subject: ADMIN_ID })
    .mutation(api.admin.incrementRemainingSessions, { sessionPackId });

  const pack = await t.run(async (ctx) => ctx.db.get(sessionPackId));
  // Guessing between the group and one-on-one 4-packs would persist a wrong
  // purchase history; leaving it unset keeps the refund on its hold/legacy-log
  // fallback, which is accurate.
  expect(pack?.productId).toBeUndefined();
  expect(pack?.mentorshipType).toBeUndefined();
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
