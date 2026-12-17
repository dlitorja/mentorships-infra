/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * P1-2: `isListed` means "publicly displayed", not "sellable" (D-6).
 * `isActive` means "accepting new students". Checkout must resolve unlisted
 * instructors (secret mentors, renewals by direct link) and must refuse an
 * instructor who is inactive or deleted.
 */

async function seedInstructor(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    slug: string;
    name: string;
    isActive: boolean;
    isListed: boolean;
    deletedAt: number;
    oneOnOneInventory: number;
    groupInventory: number;
    useKajabiCheckout: boolean;
    kajabiCheckoutUrlOneOnOne: string;
  }> = {},
): Promise<Id<"instructors">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("instructors", {
      name: overrides.name ?? "Grace Hopper",
      slug: overrides.slug ?? "grace",
      isActive: overrides.isActive ?? true,
      isListed: overrides.isListed ?? true,
      ...(overrides.deletedAt !== undefined
        ? { deletedAt: overrides.deletedAt }
        : {}),
      ...(overrides.oneOnOneInventory !== undefined
        ? { oneOnOneInventory: overrides.oneOnOneInventory }
        : {}),
      ...(overrides.groupInventory !== undefined
        ? { groupInventory: overrides.groupInventory }
        : {}),
      ...(overrides.useKajabiCheckout !== undefined
        ? { useKajabiCheckout: overrides.useKajabiCheckout }
        : {}),
      ...(overrides.kajabiCheckoutUrlOneOnOne !== undefined
        ? { kajabiCheckoutUrlOneOnOne: overrides.kajabiCheckoutUrlOneOnOne }
        : {}),
    });
  });
}

async function seedProduct(
  t: ReturnType<typeof convexTest>,
  instructorId: Id<"instructors"> | undefined,
  overrides: Partial<{ active: boolean; deletedAt: number }> = {},
): Promise<Id<"products">> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("products", {
      instructorId: instructorId ? String(instructorId) : undefined,
      title: "4 sessions",
      price: "20.00",
      currency: "usd",
      sessionsPerPack: 4,
      validityDays: 60,
      mentorshipType: "one-on-one",
      active: overrides.active ?? true,
      ...(overrides.deletedAt !== undefined
        ? { deletedAt: overrides.deletedAt }
        : {}),
    });
  });
}

// ---------------------------------------------------------------------------
// getCheckoutInstructorBySlug
// ---------------------------------------------------------------------------

test("checkout resolves an unlisted but active instructor", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, {
    isListed: false,
    isActive: true,
    oneOnOneInventory: 3,
    groupInventory: 0,
    useKajabiCheckout: true,
    kajabiCheckoutUrlOneOnOne:
      "https://home.huckleberry.art/offers/privateOffer/checkout",
  });

  const result = await t.query(api.instructors.getCheckoutInstructorBySlug, {
    slug: "grace",
  });

  expect(result).not.toBeNull();
  expect(result?.available).toBe(true);
  expect(result?.isListed).toBe(false);
  expect(result?.instructorId).toBe(result?._id);
  expect(result?.oneOnOneInventory).toBe(3);
  expect(result?.groupInventory).toBe(0);
  expect(result?.kajabiCheckoutUrlOneOnOne).toBe(
    "https://home.huckleberry.art/offers/privateOffer/checkout"
  );
});

test("checkout resolves a listed but inactive instructor with available=false", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { isListed: true, isActive: false });

  const result = await t.query(api.instructors.getCheckoutInstructorBySlug, {
    slug: "grace",
  });

  expect(result?.available).toBe(false);
  expect(result?.isActive).toBe(false);
});

test("checkout does not resolve a soft-deleted instructor", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { deletedAt: Date.now() });

  const result = await t.query(api.instructors.getCheckoutInstructorBySlug, {
    slug: "grace",
  });

  expect(result).toBeNull();
});

test("checkout prefers the active row when a slug is duplicated", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { slug: "dup", isActive: false, isListed: false });
  const liveId = await seedInstructor(t, { slug: "dup", isActive: true, isListed: false });

  const result = await t.query(api.instructors.getCheckoutInstructorBySlug, {
    slug: "dup",
  });

  expect(result?._id).toBe(liveId);
  expect(result?.available).toBe(true);
});

test("the public profile query still hides unlisted instructors", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t, { isListed: false, isActive: true });

  const result = await t.query(api.instructors.getInstructorBySlug, {
    slug: "grace",
  });

  expect(result).toBeNull();
});

// ---------------------------------------------------------------------------
// getPurchasableProductById — the checkout resolver
// ---------------------------------------------------------------------------

test("purchase resolver returns a product for an active instructor", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, { isActive: true });
  const productId = await seedProduct(t, instructorId);

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result?._id).toBe(productId);
});

test("purchase resolver allows an unlisted but active instructor", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, { isListed: false, isActive: true });
  const productId = await seedProduct(t, instructorId);

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result?._id).toBe(productId);
});

test("purchase resolver refuses a product whose instructor is inactive", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, { isActive: false });
  const productId = await seedProduct(t, instructorId);

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result).toBeNull();
});

test("purchase resolver refuses a product whose instructor is deleted", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, { deletedAt: Date.now() });
  const productId = await seedProduct(t, instructorId);

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result).toBeNull();
});

test("purchase resolver refuses an inactive product", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, { isActive: true });
  const productId = await seedProduct(t, instructorId, { active: false });

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result).toBeNull();
});

test("purchase resolver refuses a product with no instructor", async () => {
  const t = convexTest(schema, modules);
  const productId = await seedProduct(t, undefined);

  const result = await t.query(api.products.getPurchasableProductById, {
    id: productId,
  });

  expect(result).toBeNull();
});
