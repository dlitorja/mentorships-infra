/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * D-6: `isListed` controls public display, `isActive` controls whether the
 * instructor is accepting new students. A listed instructor who is paused must
 * stay visible as "currently unavailable" instead of disappearing from the
 * directory; an unlisted instructor stays hidden.
 */

async function seedInstructor(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    name: string;
    isActive: boolean;
    isListed: boolean;
    deletedAt: number;
    useKajabiCheckout: boolean;
  }> = {},
) {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("instructors", {
      name: overrides.name ?? "Instructor",
      slug: (overrides.name ?? "instructor").toLowerCase().replace(/\s+/g, "-"),
      ...(overrides.isActive !== undefined
        ? { isActive: overrides.isActive }
        : {}),
      ...(overrides.isListed !== undefined
        ? { isListed: overrides.isListed }
        : {}),
      ...(overrides.deletedAt !== undefined
        ? { deletedAt: overrides.deletedAt }
        : {}),
      ...(overrides.useKajabiCheckout !== undefined
        ? { useKajabiCheckout: overrides.useKajabiCheckout }
        : {}),
    });
  });
}

async function names(t: ReturnType<typeof convexTest>): Promise<string[]> {
  const rows = await t.query(api.instructors.getPublicInstructors, {});
  return rows.map((row) => row.name ?? "");
}

test("listed + active instructors appear and are available", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { name: "Active", isActive: true, isListed: true });

  const rows = await t.query(api.instructors.getPublicInstructors, {});

  expect(rows.map((r) => r.name)).toEqual(["Active"]);
  expect(rows[0].available).toBe(true);
});

test("listed + inactive instructors stay visible but unavailable", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { name: "Paused", isActive: false, isListed: true });

  const rows = await t.query(api.instructors.getPublicInstructors, {});

  expect(rows.map((r) => r.name)).toEqual(["Paused"]);
  expect(rows[0].available).toBe(false);
});

test("unlisted instructors stay hidden", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { name: "Secret", isActive: true, isListed: false });

  expect(await names(t)).toEqual([]);
});

test("soft-deleted instructors stay hidden", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, {
    name: "Gone",
    isActive: true,
    isListed: true,
    deletedAt: Date.now(),
  });

  expect(await names(t)).toEqual([]);
});

test("legacy rows with neither flag are treated as listed and active", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { name: "Legacy" });

  const rows = await t.query(api.instructors.getPublicInstructors, {});

  expect(rows.map((r) => r.name)).toEqual(["Legacy"]);
  expect(rows[0].available).toBe(true);
});

test("public roster includes Kajabi checkout mode flag", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { name: "Kajabi", useKajabiCheckout: true });
  await seedInstructor(t, { name: "Native", useKajabiCheckout: false });

  const rows = await t.query(api.instructors.getPublicInstructors, {});
  const byName = Object.fromEntries(rows.map((r) => [r.name, r.useKajabiCheckout]));
  expect(byName).toEqual({ Kajabi: true, Native: false });
});
