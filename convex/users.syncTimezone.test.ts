/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import schema from "./schema";
import { api } from "./_generated/api";

const modules = import.meta.glob("./**/*.ts");

test("syncUser seeds timeZone on first sign-in insert (HUC-75)", async () => {
  const t = convexTest(schema, modules);
  const user = await t
    .withIdentity({ subject: "user_tz_new", email: "new-tz@example.com" })
    .mutation(api.users.syncUser, { timeZone: "America/New_York" });

  expect(user?.timeZone).toBe("America/New_York");
});

test("syncUser fills timeZone on an existing row that has none", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_tz_fill",
      clerkId: "user_tz_fill",
      email: "fill-tz@example.com",
      role: "student",
    });
  });

  const user = await t
    .withIdentity({ subject: "user_tz_fill", email: "fill-tz@example.com" })
    .mutation(api.users.syncUser, { timeZone: "America/Chicago" });

  expect(user?.timeZone).toBe("America/Chicago");
});

test("syncUser preserves a timezone the user already saved", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_tz_saved",
      clerkId: "user_tz_saved",
      email: "saved-tz@example.com",
      role: "student",
      timeZone: "Europe/London",
    });
  });

  const user = await t
    .withIdentity({ subject: "user_tz_saved", email: "saved-tz@example.com" })
    .mutation(api.users.syncUser, { timeZone: "America/New_York" });

  expect(user?.timeZone).toBe("Europe/London");
});

test("syncUser ignores an invalid timezone value", async () => {
  const t = convexTest(schema, modules);
  const user = await t
    .withIdentity({ subject: "user_tz_invalid", email: "invalid-tz@example.com" })
    .mutation(api.users.syncUser, { timeZone: "Not/AZone" });

  expect(user?.timeZone).toBeUndefined();
});
