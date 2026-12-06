/// <reference types="vite/client" />
import { expect, test } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("getRefundRecipient resolves userId, clerkId and guest email", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_a",
      clerkId: "clerk_a",
      email: "a@example.com",
      firstName: "Ada",
      role: "student",
    });
  });

  expect(
    await t.query(internal.users.getRefundRecipient, { userId: "user_a" })
  ).toEqual({ email: "a@example.com", firstName: "Ada" });

  expect(
    await t.query(internal.users.getRefundRecipient, { userId: "clerk_a" })
  ).toEqual({ email: "a@example.com", firstName: "Ada" });

  expect(
    await t.query(internal.users.getRefundRecipient, {
      userId: "email:guest@example.com",
    })
  ).toEqual({ email: "guest@example.com", firstName: null });

  expect(
    await t.query(internal.users.getRefundRecipient, { userId: "user_missing" })
  ).toBeNull();
});
