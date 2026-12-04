/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * Fulfilment is a chain of separate mutations. A refund can commit between
 * "order is paid" and "pack exists", in which case the close-out finds nothing
 * to close and the worker would otherwise create an active pack afterwards.
 * These tests pin the transactional re-check inside the mutations that create
 * the entitlement.
 */

type Seed = {
  instructorId: Id<"instructors">;
  orderId: Id<"orders">;
  paymentId: Id<"payments">;
};

async function seed(
  t: ReturnType<typeof convexTest>,
  opts: {
    orderStatus?: "pending" | "paid" | "refunded" | "failed" | "canceled";
    paymentStatus?: "pending" | "completed" | "refunded" | "failed";
  } = {},
): Promise<Seed> {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", { name: "Grace" });
    const orderId = await ctx.db.insert("orders", {
      userId: "user_fulfilment_race",
      provider: "stripe",
      totalAmount: "100.00",
      currency: "usd",
      status: opts.orderStatus ?? "paid",
    });
    const paymentId = await ctx.db.insert("payments", {
      orderId,
      provider: "stripe",
      providerPaymentId: "pi_fulfilment_race",
      amount: "100.00",
      currency: "usd",
      status: opts.paymentStatus ?? "completed",
    });
    return { instructorId, orderId, paymentId };
  });
}

function packArgs(seedData: Seed) {
  return {
    userId: "user_fulfilment_race",
    instructorId: seedData.instructorId,
    totalSessions: 4,
    remainingSessions: 4,
    expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
    paymentId: seedData.paymentId,
  };
}

test("createSessionPack creates the pack for a paid order and completed payment", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const pack = await t.mutation(
    internal.sessionPacks.createSessionPackInternal,
    packArgs(seedData),
  );

  expect(pack?.status).toBe("active");
  expect(pack?.paymentId).toBe(seedData.paymentId);
});

test("createSessionPack refuses a refunded payment", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t, { paymentStatus: "refunded" });

  await expect(
    t.mutation(internal.sessionPacks.createSessionPackInternal, packArgs(seedData)),
  ).rejects.toThrow(/Payment is refunded/i);
});

test("createSessionPack refuses a refunded order even when the payment is still completed", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t, { orderStatus: "refunded" });

  await expect(
    t.mutation(internal.sessionPacks.createSessionPackInternal, packArgs(seedData)),
  ).rejects.toThrow(/Order is refunded/i);
});

test("createSessionPack refuses a canceled order", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t, { orderStatus: "canceled" });

  await expect(
    t.mutation(internal.sessionPacks.createSessionPackInternal, packArgs(seedData)),
  ).rejects.toThrow(/Order is canceled/i);
});

test("createSeatReservation refuses a pack closed by a refund", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const packId = await t.run(async (ctx) => {
    return await ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: Date.now(),
      status: "refunded",
      paymentId: seedData.paymentId,
      refundClosedAt: Date.now(),
    });
  });

  await expect(
    t.mutation(internal.seatReservations.createSeatReservation, {
      instructorId: seedData.instructorId,
      userId: "user_fulfilment_race",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    }),
  ).rejects.toThrow(/closed by a refund/i);
});

/**
 * Admin recovery re-runs the whole fulfilment chain for a paid order whose
 * state was marked failed. The seat already exists, so the retry must return
 * it instead of throwing a 500 (which is what made T2 unfixable from Admin).
 */
test("createSeatReservation is idempotent for an existing pack", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const packId = await t.run(async (ctx) => {
    return await ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
      status: "active",
      paymentId: seedData.paymentId,
    });
  });

  const args = {
    instructorId: seedData.instructorId,
    userId: "user_fulfilment_race",
    sessionPackId: packId,
    seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  const first = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );
  const second = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );

  expect(second?._id).toBe(first?._id);

  const seats = await t.run(async (ctx) =>
    ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", packId))
      .collect(),
  );
  expect(seats).toHaveLength(1);

  const workspaces = await t.run(async (ctx) =>
    ctx.db.query("workspaces").collect(),
  );
  expect(workspaces).toHaveLength(1);
  expect(workspaces[0].seatReservationId).toBe(first?._id);
});

test("a retry repairs a seat whose workspace is missing", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const packId = await t.run(async (ctx) => {
    return await ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      expiresAt: Date.now() + 60 * 24 * 60 * 60 * 1000,
      status: "active",
      paymentId: seedData.paymentId,
    });
  });

  const args = {
    instructorId: seedData.instructorId,
    userId: "user_fulfilment_race",
    sessionPackId: packId,
    seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  const seat = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );

  // Simulate a partially-created entitlement from an older deploy.
  await t.run(async (ctx) => {
    const workspaces = await ctx.db.query("workspaces").collect();
    for (const workspace of workspaces) {
      await ctx.db.delete(workspace._id);
    }
  });

  const retried = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );

  expect(retried?._id).toBe(seat?._id);
  const workspaces = await t.run(async (ctx) =>
    ctx.db.query("workspaces").collect(),
  );
  expect(workspaces).toHaveLength(1);
  expect(workspaces[0].seatReservationId).toBe(seat?._id);
});

test("recovering an older seat does not steal a newer seat's workspace", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const [packA, packB] = await t.run(async (ctx) => {
    const a = await ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      status: "active",
      paymentId: seedData.paymentId,
    });
    const b = await ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() + 1000,
      status: "active",
    });
    return [a, b];
  });

  const seatArgs = (sessionPackId: Id<"sessionPacks">) => ({
    instructorId: seedData.instructorId,
    userId: "user_fulfilment_race",
    sessionPackId,
    seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  });

  const seatA = await t.mutation(
    internal.seatReservations.createSeatReservation,
    seatArgs(packA),
  );
  const seatB = await t.mutation(
    internal.seatReservations.createSeatReservation,
    seatArgs(packB),
  );

  const reclaimedA = await t.mutation(
    internal.seatReservations.createSeatReservation,
    seatArgs(packA),
  );

  expect(reclaimedA?._id).toBe(seatA?._id);
  const workspaces = await t.run(async (ctx) =>
    ctx.db.query("workspaces").collect(),
  );
  expect(workspaces).toHaveLength(1);
  // The newer seat owns the shared workspace; re-sending A must not point it
  // back at A.
  expect(workspaces[0].seatReservationId).toBe(seatB?._id);
});

test("a retry does not create a second workspace when the linked one is archived", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const packId = await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      status: "active",
      paymentId: seedData.paymentId,
    }),
  );

  const args = {
    instructorId: seedData.instructorId,
    userId: "user_fulfilment_race",
    sessionPackId: packId,
    seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  const seat = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );
  await t.run(async (ctx) => {
    const workspace = await ctx.db.query("workspaces").first();
    await ctx.db.patch(workspace!._id, {
      archivedAt: Date.now(),
    });
  });

  const retried = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );

  expect(retried?._id).toBe(seat?._id);
  const workspaces = await t.run(async (ctx) =>
    ctx.db.query("workspaces").collect(),
  );
  expect(workspaces).toHaveLength(1);
  expect(workspaces[0].seatReservationId).toBe(seat?._id);
  expect(workspaces[0].archivedAt).toBeTypeOf("number");
});

test("a released seat is returned without reviving its workspace link", async () => {
  const t = convexTest(schema, modules);
  const seedData = await seed(t);

  const packId = await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId: "user_fulfilment_race",
      instructorId: seedData.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      status: "active",
      paymentId: seedData.paymentId,
    }),
  );

  const args = {
    instructorId: seedData.instructorId,
    userId: "user_fulfilment_race",
    sessionPackId: packId,
    seatExpiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
  };

  const seat = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );
  await t.run(async (ctx) => {
    await ctx.db.patch(seat!._id, { status: "released" });
  });

  const retried = await t.mutation(
    internal.seatReservations.createSeatReservation,
    args,
  );

  // The mutation is still idempotent, but the worker predicate refuses a
  // released seat, so the run aborts instead of continuing to `done`.
  expect(retried?._id).toBe(seat?._id);
  const workspaces = await t.run(async (ctx) =>
    ctx.db.query("workspaces").collect(),
  );
  expect(workspaces).toHaveLength(1);
  expect(workspaces[0].seatReservationId).toBe(seat?._id);
});
