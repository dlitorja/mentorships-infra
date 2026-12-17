/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * Regression guard for the 2026-12-17 Rakasa group retirement.
 *
 * The live Kajabi inventory has no group mentorship offer for Rakasa, so
 * reseeding must not recreate an active group product or restore group
 * inventory. The one-on-one offering must remain intact.
 */
test("seedInstructorsWithProducts does not recreate Rakasa group mentorship", async () => {
  const t = convexTest(schema, modules);

  const result = await t.mutation(internal.seed.seedInstructorsWithProducts, {});
  const rakasaResult = result.results.find((row) => row.slug === "rakasa");
  expect(rakasaResult).toBeDefined();
  expect(rakasaResult?.groupProductId).toBeNull();
  expect(rakasaResult?.groupInventory).toBe(0);

  const snapshot = await t.run(async (ctx) => {
    const instructors = await ctx.db.query("instructors").collect();
    const products = await ctx.db.query("products").collect();
    return { instructors, products };
  });

  const rakasa = snapshot.instructors.find((row) => row.slug === "rakasa");
  expect(rakasa).toBeDefined();
  expect(rakasa?.oneOnOneInventory).toBe(2);
  expect(rakasa?.groupInventory).toBe(0);

  const rakasaProducts = snapshot.products.filter(
    (product) => product.instructorId === rakasa?._id
  );
  const groupProducts = snapshot.products.filter(
    (product) => product.mentorshipType === "group"
  );
  expect(groupProducts).toEqual([]);
  expect(rakasaProducts).toHaveLength(1);
  expect(rakasaProducts[0]).toMatchObject({
    title: "1-on-1 Mentorship",
    description: "Rakasa - 1-on-1 mentorship subscription (billed monthly)",
    price: "600",
    mentorshipType: "one-on-one",
    active: true,
  });
});
