/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seedProducts(t: ReturnType<typeof convexTest>) {
  let ids: { first: Id<"products">; second: Id<"products"> } | null = null;
  await t.run(async (ctx) => {
    const first = await ctx.db.insert("products", {
      title: "Pack A",
      price: "5.00",
      currency: "usd",
      sessionsPerPack: 1,
      validityDays: 30,
      mentorshipType: "oneOnOne",
      active: true,
    });
    const second = await ctx.db.insert("products", {
      title: "Pack B",
      price: "5.00",
      currency: "usd",
      sessionsPerPack: 1,
      validityDays: 30,
      mentorshipType: "oneOnOne",
      active: true,
    });
    ids = { first, second };
  });
  if (!ids) throw new Error("seed failed");
  return ids;
}

test("createOrder dedupes a double-submit inside the window", async () => {
  const t = convexTest(schema, modules);
  const products = await seedProducts(t);

  const args = {
    userId: "user_student",
    provider: "paypal" as const,
    totalAmount: "5.00",
    currency: "usd",
    productId: products.first,
    dedupeWindowMs: 60_000,
  };

  const first = await t.mutation(internal.orders.createOrderInternal, args);
  const second = await t.mutation(internal.orders.createOrderInternal, args);

  expect(second?._id).toBe(first?._id);

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(1);
  expect(orders[0]?.productId).toBe(products.first);
});

test("a different product or provider is not deduped", async () => {
  const t = convexTest(schema, modules);
  const products = await seedProducts(t);

  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "paypal",
    totalAmount: "5.00",
    currency: "usd",
    productId: products.first,
    dedupeWindowMs: 60_000,
  });
  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "paypal",
    totalAmount: "5.00",
    currency: "usd",
    productId: products.second,
    dedupeWindowMs: 60_000,
  });
  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "stripe",
    totalAmount: "5.00",
    currency: "usd",
    productId: products.first,
    dedupeWindowMs: 60_000,
  });

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(3);
});

test("the shared guest owner is never deduped", async () => {
  const t = convexTest(schema, modules);
  const products = await seedProducts(t);

  const args = {
    userId: "guest",
    provider: "paypal" as const,
    totalAmount: "5.00",
    currency: "usd",
    productId: products.first,
    dedupeWindowMs: 60_000,
  };

  await t.mutation(internal.orders.createOrderInternal, args);
  await t.mutation(internal.orders.createOrderInternal, args);

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(2);
});

test("a failed order stores the provider failure", async () => {
  const t = convexTest(schema, modules);

  const order = await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "paypal",
    totalAmount: "5.00",
    currency: "usd",
  });

  await t.mutation(api.orders.updateOrder, {
    id: order!._id,
    status: "failed",
    failureCode: "invalid_client",
    failureMessage: "Client Authentication failed",
  });

  const updated = await t.run(async (ctx) => ctx.db.get(order!._id));
  expect(updated?.status).toBe("failed");
  expect(updated?.failureCode).toBe("invalid_client");
  expect(updated?.failureMessage).toBe("Client Authentication failed");
});

test("a recently failed order is reused and reset instead of creating a second", async () => {
  const t = convexTest(schema, modules);
  const products = await seedProducts(t);

  const args = {
    userId: "user_student",
    provider: "paypal" as const,
    totalAmount: "5.00",
    currency: "usd",
    productId: products.first,
    dedupeWindowMs: 60_000,
  };

  const first = await t.mutation(internal.orders.createOrderInternal, args);
  await t.mutation(api.orders.updateOrder, {
    id: first!._id,
    status: "failed",
    failureCode: "INVALID_REQUEST",
    failureMessage: "Request is not well-formed",
  });

  const second = await t.mutation(internal.orders.createOrderInternal, args);

  expect(second?._id).toBe(first?._id);
  expect(second?.status).toBe("pending");
  expect(second?.failureCode).toBeUndefined();
  expect(second?.failureMessage).toBeUndefined();

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(1);
});
