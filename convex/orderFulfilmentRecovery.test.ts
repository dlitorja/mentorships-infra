/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const snapshot = {
  name: "4 sessions",
  price: "20.00",
  currency: "usd",
  sessionsPerPack: 4,
  validityDays: 60,
  instructorId: "instructors_1",
  mentorshipType: "one-on-one",
  paypalProductId: "paypal_prod_1",
};

async function seedOrder(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    status: "pending" | "paid" | "refunded" | "failed" | "canceled";
    fulfilmentState: "pending" | "fulfilling" | "done" | "failed";
    providerOrderId: string;
    checkoutAttempt: number;
  }> = {},
): Promise<Id<"orders">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("orders", {
      userId: "user_buyer",
      status: overrides.status ?? "paid",
      provider: "paypal",
      totalAmount: "20.00",
      currency: "usd",
      ...(overrides.fulfilmentState
        ? { fulfilmentState: overrides.fulfilmentState }
        : {}),
      ...(overrides.providerOrderId
        ? { providerOrderId: overrides.providerOrderId }
        : {}),
      ...(overrides.checkoutAttempt !== undefined
        ? { checkoutAttempt: overrides.checkoutAttempt }
        : {}),
    });
  });
}

test("order creation stores the product snapshot; a retry backfills it", async () => {
  const t = convexTest(schema, modules);
  const productId = await t.run(async (ctx) =>
    ctx.db.insert("products", {
      title: "4 sessions",
      price: "20.00",
      currency: "usd",
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "one-on-one",
      active: true,
    }),
  );

  const order = await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_buyer",
    provider: "paypal",
    totalAmount: "20.00",
    productId,
    productSnapshot: snapshot,
  });

  expect(order?.productSnapshot?.sessionsPerPack).toBe(4);
  expect(order?.productSnapshot?.instructorId).toBe("instructors_1");

  // Simulate an order created before W4 (no snapshot) being reused: the retry
  // fills it in.
  await t.run(async (ctx) => {
    await ctx.db.patch(order!._id, { productSnapshot: undefined });
  });
  const retried = await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_buyer",
    provider: "paypal",
    totalAmount: "20.00",
    productId,
    dedupeWindowMs: 60_000,
    productSnapshot: snapshot,
  });
  expect(retried?._id).toBe(order!._id);
  expect(retried?.productSnapshot?.price).toBe("20.00");
});

test("setFulfilmentState records failed and cannot regress a done order", async () => {
  const t = convexTest(schema, modules);
  const id = await seedOrder(t, { status: "paid" });

  await t.mutation(internal.orders.setFulfilmentState, {
    id,
    state: "failed",
    error: "product missing",
  });
  let order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.fulfilmentState).toBe("failed");
  expect(order?.fulfilmentError).toBe("product missing");

  await t.mutation(internal.orders.setFulfilmentState, {
    id,
    state: "done",
  });
  order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.fulfilmentState).toBe("done");
  expect(order?.fulfilmentError).toBeUndefined();

  const regress = await t.mutation(internal.orders.setFulfilmentState, {
    id,
    state: "failed",
    error: "late failure",
  });
  expect(regress.updated).toBe(false);
  order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.fulfilmentState).toBe("done");
});

test("bumpCheckoutAttempt gives a retry a fresh invoice attempt", async () => {
  const t = convexTest(schema, modules);
  const id = await seedOrder(t, {
    status: "pending",
    providerOrderId: "PAYPAL-ORDER-1",
  });

  const first = await t.mutation(internal.orders.bumpCheckoutAttempt, { id });
  expect(first.attempt).toBe(1);
  let order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.checkoutAttempt).toBe(1);
  // The old provider reference is cleared so the retry creates a new order.
  expect(order?.providerOrderId).toBeUndefined();

  const second = await t.mutation(internal.orders.bumpCheckoutAttempt, { id });
  expect(second.attempt).toBe(2);
});

test("a capture failure is scoped to its PayPal order and survives a bump", async () => {
  const t = convexTest(schema, modules);
  const id = await seedOrder(t, {
    status: "pending",
    providerOrderId: "PAYPAL-ORDER-1",
  });

  await t.mutation(internal.orders.recordFulfilmentError, {
    id,
    code: "DUPLICATE_INVOICE_ID",
    message: "Invoice ID has already been used.",
    debugId: "debug_1",
    providerOrderId: "PAYPAL-ORDER-1",
  });

  // The next attempt gets a fresh PayPal order but keeps the diagnosis for the
  // old one, so Admin still sees why it failed and the old success page keeps
  // its retry disabled.
  await t.mutation(internal.orders.bumpCheckoutAttempt, { id });
  const order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.checkoutAttempt).toBe(1);
  expect(order?.providerOrderId).toBeUndefined();
  expect(order?.failureCode).toBe("DUPLICATE_INVOICE_ID");
  expect(order?.failureProviderOrderId).toBe("PAYPAL-ORDER-1");

  const status = await t.query(internal.orders.getCheckoutStatus, { id });
  expect(status?.failureProviderOrderId).toBe("PAYPAL-ORDER-1");
});

test("bumpCheckoutAttempt refuses a paid order", async () => {
  const t = convexTest(schema, modules);
  const id = await seedOrder(t, {
    status: "paid",
    providerOrderId: "PAYPAL-ORDER-1",
    checkoutAttempt: 1,
  });

  const result = await t.mutation(internal.orders.bumpCheckoutAttempt, { id });
  expect(result.attempt).toBe(1);
  const order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.checkoutAttempt).toBe(1);
});

test("needs-attention lists paid, unfinished, old-enough orders only", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });

  const failed = await seedOrder(t, {
    status: "paid",
    fulfilmentState: "failed",
  });
  await seedOrder(t, { status: "paid", fulfilmentState: "done" });
  await seedOrder(t, { status: "pending" });
  // Legacy paid order from before W4: no state, already fulfilled.
  await seedOrder(t, { status: "paid" });

  // olderThanMs: 0 includes rows created a moment ago.
  const rows = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.orders.getOrdersNeedingAttention, { olderThanMs: 0 });

  expect(rows.map((row) => row.id)).toEqual([failed]);
  expect(rows[0].fulfilmentState).toBe("failed");
});

test("the attention window starts when fulfilment last changed", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });

  const inFlight = await seedOrder(t, {
    status: "paid",
    fulfilmentState: "fulfilling",
  });
  const stuck = await seedOrder(t, {
    status: "paid",
    fulfilmentState: "fulfilling",
  });

  // The worker just claimed `inFlight`; the other run died 20 minutes ago.
  await t.run(async (ctx) => {
    await ctx.db.patch(inFlight, { fulfilmentUpdatedAt: Date.now() });
    await ctx.db.patch(stuck, {
      fulfilmentUpdatedAt: Date.now() - 20 * 60 * 1000,
    });
  });

  const rows = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.orders.getOrdersNeedingAttention, {});
  expect(rows.map((row) => row.id)).toEqual([stuck]);
});

test("setFulfilmentState records when it changed", async () => {
  const t = convexTest(schema, modules);
  const id = await seedOrder(t, { status: "paid" });

  await t.mutation(internal.orders.setFulfilmentState, {
    id,
    state: "fulfilling",
  });
  const order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.fulfilmentUpdatedAt).toBeTypeOf("number");
  expect(order?.fulfilmentUpdatedAt).toBeGreaterThan(0);
});
