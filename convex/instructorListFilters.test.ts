/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("admin.getAllInstructors omits soft-deleted instructors", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
    await ctx.db.insert("instructors", { name: "Active", slug: "active" });
    await ctx.db.insert("instructors", {
      name: "Deleted",
      slug: "deleted",
      deletedAt: Date.now(),
    });
  });

  const rows = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.admin.getAllInstructors, {});

  expect(rows).toHaveLength(1);
  const instructor = await t.run((ctx) => ctx.db.get(rows[0].id));
  expect(instructor?.name).toBe("Active");
});
