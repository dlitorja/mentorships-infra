/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("createOrder dedupes a double-submit inside the window", async () => {
  const t = convexTest(schema, modules);

  const args = {
    userId: "user_student",
    provider: "paypal" as const,
    totalAmount: "5.00",
    currency: "usd",
    dedupeWindowMs: 60_000,
  };

  const first = await t.mutation(internal.orders.createOrderInternal, args);
  const second = await t.mutation(internal.orders.createOrderInternal, args);

  expect(second?._id).toBe(first?._id);

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(1);
});

test("a different amount or provider is not deduped", async () => {
  const t = convexTest(schema, modules);

  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "paypal",
    totalAmount: "5.00",
    currency: "usd",
    dedupeWindowMs: 60_000,
  });
  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "paypal",
    totalAmount: "10.00",
    currency: "usd",
    dedupeWindowMs: 60_000,
  });
  await t.mutation(internal.orders.createOrderInternal, {
    userId: "user_student",
    provider: "stripe",
    totalAmount: "5.00",
    currency: "usd",
    dedupeWindowMs: 60_000,
  });

  const orders = await t.run(async (ctx) => ctx.db.query("orders").collect());
  expect(orders).toHaveLength(3);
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
