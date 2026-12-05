/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("sign-in link status is stored and returned by the checkout status", async () => {
  const t = convexTest(schema, modules);
  const id = await t.run(async (ctx) => {
    return await ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "stripe",
      totalAmount: "20.00",
      currency: "usd",
    });
  });

  await t.mutation(internal.orders.setSignInLinkStatus, {
    id,
    status: "failed",
  });

  let status = await t.query(internal.orders.getCheckoutStatus, { id });
  expect(status?.signInLinkStatus).toBe("failed");
  expect(status?.signInLinkSentAt).toBeNull();

  await t.mutation(internal.orders.setSignInLinkStatus, {
    id,
    status: "sent",
  });
  status = await t.query(internal.orders.getCheckoutStatus, { id });
  expect(status?.signInLinkStatus).toBe("sent");
  expect(status?.signInLinkSentAt).toBeTypeOf("number");
});

test("marking a previously sent link as failed clears the sent timestamp", async () => {
  const t = convexTest(schema, modules);
  const id = await t.run(async (ctx) => {
    return await ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "paypal",
      totalAmount: "20.00",
      currency: "usd",
    });
  });

  await t.mutation(internal.orders.setSignInLinkStatus, {
    id,
    status: "sent",
  });
  await t.mutation(internal.orders.setSignInLinkStatus, {
    id,
    status: "failed",
  });

  const order = await t.run((ctx) => ctx.db.get(id));
  expect(order?.signInLinkStatus).toBe("failed");
  expect(order?.signInLinkSentAt).toBeUndefined();
});
