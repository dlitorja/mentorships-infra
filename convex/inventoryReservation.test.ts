/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * W2: inventory is REMAINING SELLABLE (D-1). The order creation reserves one
 * unit atomically; fulfilment consumes the hold without decrementing again;
 * abandon/expiry/cancel releases it exactly once; a seat release returns it
 * exactly once.
 */

async function seedInstructor(
  t: ReturnType<typeof convexTest>,
  oneOnOneInventory = 5,
): Promise<Id<"instructors">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("instructors", {
      name: "Grace Hopper",
      slug: "grace",
      oneOnOneInventory,
      groupInventory: 5,
    });
  });
}

async function seedProduct(
  t: ReturnType<typeof convexTest>,
  instructorId: Id<"instructors">,
): Promise<Id<"products">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("products", {
      instructorId: String(instructorId),
      title: "4 sessions",
      price: "20.00",
      currency: "usd",
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "one-on-one",
      active: true,
    });
  });
}

async function inventory(
  t: ReturnType<typeof convexTest>,
  instructorId: Id<"instructors">,
): Promise<number> {
  const inst = await t.run((ctx) => ctx.db.get(instructorId));
  return (inst?.oneOnOneInventory as number | undefined) ?? 0;
}

async function holdFor(
  t: ReturnType<typeof convexTest>,
  orderId: Id<"orders">,
) {
  return await t.run((ctx) =>
    ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", orderId))
      .first(),
  );
}

async function createOrder(
  t: ReturnType<typeof convexTest>,
  args: {
    userId: string;
    instructorId: Id<"instructors">;
    productId: Id<"products">;
    type?: "oneOnOne" | "group";
  },
) {
  return await t.mutation(internal.orders.createOrderInternal, {
    userId: args.userId,
    provider: "stripe",
    totalAmount: "20.00",
    currency: "usd",
    productId: args.productId,
    dedupeWindowMs: 60_000,
    reserveInventory: {
      instructorId: args.instructorId,
      mentorshipType: args.type ?? "oneOnOne",
    },
  });
}

// ---------------------------------------------------------------------------
// Reservation
// ---------------------------------------------------------------------------

test("creating an order reserves one unit and records a held row", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  expect(await inventory(t, instructorId)).toBe(4);
  const hold = await holdFor(t, order!._id);
  expect(hold?.status).toBe("held");
  expect(hold?.mentorshipType).toBe("oneOnOne");
});

test("two buyers for the last seat: one order, one refusal", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 1);
  const productId = await seedProduct(t, instructorId);

  await createOrder(t, { userId: "user_a", instructorId, productId });

  await expect(
    createOrder(t, { userId: "user_b", instructorId, productId }),
  ).rejects.toThrow(/SOLD_OUT/);

  expect(await inventory(t, instructorId)).toBe(0);
});

test("a deduped double-submit does not reserve twice", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const first = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  const second = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  expect(second!._id).toBe(first!._id);
  expect(await inventory(t, instructorId)).toBe(4);
});

test("a failed checkout releases the reservation; a retry re-takes it", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  expect(await inventory(t, instructorId)).toBe(4);

  process.env.CONVEX_HTTP_KEY = "test-convex-http-key";
  await t.mutation(api.orders.updateOrder, {
    id: order!._id,
    status: "failed",
    serviceKey: "test-convex-http-key",
  });
  expect(await inventory(t, instructorId)).toBe(5);
  expect((await holdFor(t, order!._id))?.status).toBe("released");

  const retry = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  expect(retry!._id).toBe(order!._id);
  expect(await inventory(t, instructorId)).toBe(4);
  expect((await holdFor(t, order!._id))?.status).toBe("held");
});

test("canceling a pending order releases the reservation", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  await t.mutation(internal.orders.cancelOrderInternal, { id: order!._id });

  expect(await inventory(t, instructorId)).toBe(5);
  expect((await holdFor(t, order!._id))?.status).toBe("released");
});

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

test("the expiry sweep releases a hold for an unpaid order", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  await t.run(async (ctx) => {
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, { expiresAt: Date.now() - 1_000 });
  });

  const result = await t.mutation(
    internal.instructors.releaseExpiredHolds,
    {},
  );

  expect(result.released).toBe(1);
  expect(await inventory(t, instructorId)).toBe(5);
  expect((await holdFor(t, order!._id))?.status).toBe("released");
});

test("the expiry sweep skips a paid order's hold", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  await t.run(async (ctx) => {
    await ctx.db.patch(order!._id, { status: "paid" });
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, { expiresAt: Date.now() - 1_000 });
  });

  const result = await t.mutation(
    internal.instructors.releaseExpiredHolds,
    {},
  );

  expect(result.released).toBe(0);
  expect(await inventory(t, instructorId)).toBe(4);
});

// ---------------------------------------------------------------------------
// Consume
// ---------------------------------------------------------------------------

test("consuming a live hold does not decrement again and is idempotent", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  const first = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order!._id,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_1",
  });
  expect(first.applied).toBe(true);
  expect(await inventory(t, instructorId)).toBe(4);
  expect((await holdFor(t, order!._id))?.status).toBe("consumed");

  const second = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order!._id,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_1",
  });
  expect(second.applied).toBe(false);
  expect(await inventory(t, instructorId)).toBe(4);
});

test("consuming an expired hold re-acquires a unit when one is available", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 1);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  // Simulate the sweep returning the unit while the buyer paid late.
  await t.run(async (ctx) => {
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, {
      status: "released",
      expiresAt: Date.now() - 1_000,
    });
    await ctx.db.patch(instructorId, { oneOnOneInventory: 1 });
  });

  const result = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order!._id,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_late",
  });

  expect(result.reacquired).toBe(true);
  expect(await inventory(t, instructorId)).toBe(0);
  expect((await holdFor(t, order!._id))?.status).toBe("consumed");
});

test("consuming an expired hold with no stock fails loudly", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 1);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  await t.run(async (ctx) => {
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, {
      status: "released",
      expiresAt: Date.now() - 1_000,
    });
    await ctx.db.patch(instructorId, { oneOnOneInventory: 0 });
  });

  await expect(
    t.mutation(internal.instructors.consumeInventoryHold, {
      orderId: order!._id,
      instructorId,
      type: "oneOnOne",
      purchaseId: "checkout:payment_late",
    }),
  ).rejects.toThrow(/No inventory available/);
});

test("a legacy order with no hold still decrements once", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const order = await t.run(async (ctx) => {
    return await ctx.db.insert("orders", {
      userId: "user_legacy",
      provider: "stripe",
      totalAmount: "20.00",
      currency: "usd",
      status: "paid",
    });
  });

  const first = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_legacy",
  });
  expect(first.legacy).toBe(true);
  expect(first.applied).toBe(true);
  expect(await inventory(t, instructorId)).toBe(4);

  const second = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_legacy",
  });
  expect(second.applied).toBe(false);
  expect(await inventory(t, instructorId)).toBe(4);
});

// ---------------------------------------------------------------------------
// Seat release returns the unit exactly once
// ---------------------------------------------------------------------------

async function seedFulfilledPack(
  t: ReturnType<typeof convexTest>,
  opts: { seatStatus?: "active" | "grace" } = {},
) {
  return await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", {
      name: "Grace Hopper",
      slug: "grace",
      oneOnOneInventory: 4, // one unit already taken by the sale
    });
    const orderId = await ctx.db.insert("orders", {
      userId: "user_a",
      provider: "stripe",
      totalAmount: "20.00",
      currency: "usd",
      status: "paid",
    });
    const paymentId = await ctx.db.insert("payments", {
      orderId,
      provider: "stripe",
      providerPaymentId: "pi_inventory_test",
      amount: "20.00",
      currency: "usd",
      status: "completed",
    });
    const holdId = await ctx.db.insert("inventoryHolds", {
      orderId,
      instructorId,
      mentorshipType: "oneOnOne",
      status: "consumed",
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      consumedAt: Date.now(),
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "user_a",
      instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: Date.now(),
      status: "active",
      paymentId,
      mentorshipType: "oneOnOne",
    });
    const seatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: "user_a",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 60_000,
      status: opts.seatStatus ?? "active",
    });
    return { instructorId, orderId, paymentId, holdId, packId, seatId };
  });
}

test("releasing a seat returns its unit exactly once", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedFulfilledPack(t);

  const first = await t.mutation(internal.seatReservations.releaseSeatById, {
    seatId: seed.seatId,
  });
  expect(first.inventoryRestored).toBe(true);
  expect(await inventory(t, seed.instructorId)).toBe(5);
  expect((await holdFor(t, seed.orderId))?.status).toBe("released");

  const second = await t.mutation(internal.seatReservations.releaseSeatById, {
    seatId: seed.seatId,
  });
  expect(second.released).toBe(false);
  expect(await inventory(t, seed.instructorId)).toBe(5);
});

test("refund close-out releases the seat and returns the unit once", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedFulfilledPack(t);

  const first = await t.mutation(internal.sessionPacks.closeOutRefund, {
    sessionPackId: seed.packId,
  });
  expect(first.seatReleased).toBe(true);
  expect(first.inventoryRestored).toBe(true);
  expect(await inventory(t, seed.instructorId)).toBe(5);

  const second = await t.mutation(internal.sessionPacks.closeOutRefund, {
    sessionPackId: seed.packId,
  });
  expect(second.alreadyClosed).toBe(true);
  expect(await inventory(t, seed.instructorId)).toBe(5);
});

test("checkSeatAvailability treats inventory as remaining, not capacity", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedFulfilledPack(t);

  const result = await t.query(api.instructors.checkSeatAvailability, {
    instructorId: seed.instructorId,
  });

  // 4 remaining and 1 active seat must read as 4, not 3.
  expect(result.remainingSeats).toBe(4);
  expect(result.activeSeats).toBe(1);
  expect(result.available).toBe(true);
});

test("re-submitting before the sweep does not reserve a second unit", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);

  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  // TTL elapsed, but the 5-minute sweep has not run yet.
  await t.run(async (ctx) => {
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, { expiresAt: Date.now() - 1_000 });
  });

  const retry = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  expect(retry!._id).toBe(order!._id);
  expect(await inventory(t, instructorId)).toBe(4);
  const hold = await holdFor(t, order!._id);
  expect(hold?.status).toBe("held");
  expect(hold!.expiresAt).toBeGreaterThan(Date.now());
});

test("consuming a held-but-expired hold consumes it instead of re-acquiring", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });
  await t.run(async (ctx) => {
    const hold = await ctx.db
      .query("inventoryHolds")
      .withIndex("by_orderId", (q) => q.eq("orderId", order!._id))
      .first();
    await ctx.db.patch(hold!._id, { expiresAt: Date.now() - 1_000 });
  });

  const result = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order!._id,
    instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_held",
  });

  expect(result.applied).toBe(true);
  expect(result.reacquired).toBe(false);
  expect(await inventory(t, instructorId)).toBe(4);
  expect((await holdFor(t, order!._id))?.status).toBe("consumed");
});

test("a refunded order's released hold is not re-taken by a late consume", async () => {
  const t = convexTest(schema, modules);
  const seed = await seedFulfilledPack(t);

  // The refund finishes before the worker reaches its inventory step:
  // close-out releases the hold and returns the unit, and the payment path
  // marks the order refunded.
  await t.mutation(internal.sessionPacks.closeOutRefund, {
    sessionPackId: seed.packId,
  });
  await t.run(async (ctx) => {
    await ctx.db.patch(seed.orderId, { status: "refunded" });
  });
  expect(await inventory(t, seed.instructorId)).toBe(5);

  const late = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: seed.orderId,
    instructorId: seed.instructorId,
    type: "oneOnOne",
    purchaseId: "checkout:payment_1",
  });

  expect(late.applied).toBe(false);
  expect(late.reason).toBe("terminal");
  expect(await inventory(t, seed.instructorId)).toBe(5);
});

test("the drift audit ignores same-timestamp multi-write rows", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 3);
  const at = Date.now();
  await t.run(async (ctx) => {
    // Two releases in one mutation: an intermediate 5→4 and the final 4→3.
    await ctx.db.insert("inventoryChangeLog", {
      instructorSlug: "grace",
      mentorshipType: "oneOnOne",
      changeType: "seat_released",
      oldValue: 5,
      newValue: 4,
      changedAt: at,
      source: "test",
      purchaseId: "release-a",
    });
    await ctx.db.insert("inventoryChangeLog", {
      instructorSlug: "grace",
      mentorshipType: "oneOnOne",
      changeType: "seat_released",
      oldValue: 4,
      newValue: 3,
      changedAt: at,
      source: "test",
      purchaseId: "release-b",
    });
  });

  const clean = await t.query(internal.instructors.getInventoryDrift, {});
  expect(clean).toEqual([]);

  // A real mismatch is still reported.
  await t.run(async (ctx) => {
    await ctx.db.patch(instructorId, { oneOnOneInventory: 2 });
  });
  const drift = await t.query(internal.instructors.getInventoryDrift, {});
  expect(drift).toHaveLength(1);
  expect(drift[0].expected).toBe(3);
});

test("an untrusted failed update does not release a payable seat", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
  });

  // No service key: anyone with the order id can record a failure, but the
  // seat stays reserved while the provider checkout is still payable.
  await t.mutation(api.orders.updateOrder, {
    id: order!._id,
    status: "failed",
  });

  expect(await inventory(t, instructorId)).toBe(4);
  expect((await holdFor(t, order!._id))?.status).toBe("held");
});

test("a product type change at fulfilment moves the reservation", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
    type: "oneOnOne",
  });

  const result = await t.mutation(internal.instructors.consumeInventoryHold, {
    orderId: order!._id,
    instructorId,
    type: "group",
    purchaseId: "checkout:payment_changed",
  });

  const inst = await t.run((ctx) => ctx.db.get(instructorId));
  expect(result.applied).toBe(true);
  // The old one-on-one unit is returned; the group pool funds the sale.
  expect(inst?.oneOnOneInventory).toBe(5);
  expect(inst?.groupInventory).toBe(4);
  expect((await holdFor(t, order!._id))?.mentorshipType).toBe("group");
  expect((await holdFor(t, order!._id))?.status).toBe("consumed");
});

test("a type change with no stock in the new pool rolls back and fails", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  await t.run(async (ctx) => {
    await ctx.db.patch(instructorId, { groupInventory: 0 });
  });
  const productId = await seedProduct(t, instructorId);
  const order = await createOrder(t, {
    userId: "user_a",
    instructorId,
    productId,
    type: "oneOnOne",
  });

  await expect(
    t.mutation(internal.instructors.consumeInventoryHold, {
      orderId: order!._id,
      instructorId,
      type: "group",
      purchaseId: "checkout:payment_changed",
    }),
  ).rejects.toThrow(/No inventory available/);

  // Transaction rolled back: the one-on-one unit is still held, not returned.
  const inst = await t.run((ctx) => ctx.db.get(instructorId));
  expect(inst?.oneOnOneInventory).toBe(4);
  expect(inst?.groupInventory).toBe(0);
  expect((await holdFor(t, order!._id))?.status).toBe("held");
});
