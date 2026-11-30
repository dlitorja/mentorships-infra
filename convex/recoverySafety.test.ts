/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("inventory decrement is idempotent per payment", async () => {
  const t = convexTest(schema, modules);

  let instructorId: string | null = null;
  await t.run(async (ctx) => {
    instructorId = await ctx.db.insert("instructors", {
      name: "Inv Instructor",
      slug: "inv-instructor",
      email: "inv@example.com",
      isActive: true,
      isNew: false,
      oneOnOneInventory: 5,
      groupInventory: 0,
    });
  });

  const args = {
    id: instructorId! as never,
    type: "oneOnOne" as const,
    purchaseId: "checkout:payment_1",
  };

  const first = await t.mutation(
    internal.instructors.decrementInventoryForPayment,
    args
  );
  const second = await t.mutation(
    internal.instructors.decrementInventoryForPayment,
    args
  );

  const instructor = await t.run(async (ctx) => ctx.db.get(instructorId! as never));
  const logs = await t.run(async (ctx) =>
    ctx.db.query("inventoryChangeLog").collect()
  );

  expect(first.applied).toBe(true);
  expect(second.applied).toBe(false);
  expect((instructor as { oneOnOneInventory?: number })?.oneOnOneInventory).toBe(4);
  expect(logs).toHaveLength(1);
});

test("recovery claims are single-flight until the pass records a result", async () => {
  const t = convexTest(schema, modules);

  let orderId: string | null = null;
  await t.run(async (ctx) => {
    orderId = await ctx.db.insert("orders", {
      userId: "user_student",
      status: "pending",
      provider: "paypal",
      totalAmount: "5.00",
      currency: "usd",
    });
  });

  const first = await t.mutation(internal.orders.claimReconciliation, {
    id: orderId! as never,
  });
  const second = await t.mutation(internal.orders.claimReconciliation, {
    id: orderId! as never,
  });

  expect(first.claimed).toBe(true);
  expect(second.claimed).toBe(false);

  await t.mutation(internal.orders.recordReconciliation, {
    id: orderId! as never,
    providerStatus: "COMPLETED/none",
  });

  const third = await t.mutation(internal.orders.claimReconciliation, {
    id: orderId! as never,
  });
  expect(third.claimed).toBe(true);
});

test("a recovery that never fulfils records a visible failure", async () => {
  const t = convexTest(schema, modules);

  let orderId: string | null = null;
  await t.run(async (ctx) => {
    orderId = await ctx.db.insert("orders", {
      userId: "user_student",
      status: "pending",
      provider: "paypal",
      totalAmount: "5.00",
      currency: "usd",
    });
  });

  await t.mutation(internal.orders.recordFulfilmentError, {
    id: orderId! as never,
    code: "fulfilment_not_started",
    message: "Provider reported COMPLETED, but the order is still pending after re-send.",
  });

  const order = await t.run(async (ctx) => ctx.db.get(orderId! as never));
  expect((order as { failureCode?: string })?.failureCode).toBe(
    "fulfilment_not_started"
  );
  expect((order as { status?: string })?.status).toBe("pending");
});

test("a capture failure records the provider code and debug id", async () => {
  const t = convexTest(schema, modules);

  let orderId: string | null = null;
  await t.run(async (ctx) => {
    orderId = await ctx.db.insert("orders", {
      userId: "user_student",
      status: "pending",
      provider: "paypal",
      totalAmount: "5.00",
      currency: "usd",
    });
  });

  await t.mutation(internal.orders.recordFulfilmentError, {
    id: orderId! as never,
    code: "INSTRUMENT_DECLINED",
    message: "The instrument presented was declined.",
    debugId: "debug-decline-123",
  });

  const order = await t.run(async (ctx) => ctx.db.get(orderId! as never));
  expect((order as { failureCode?: string })?.failureCode).toBe("INSTRUMENT_DECLINED");
  expect((order as { failureDebugId?: string })?.failureDebugId).toBe(
    "debug-decline-123"
  );
});
