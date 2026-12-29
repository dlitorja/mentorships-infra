/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function seedInstructor(t: ReturnType<typeof convexTest>): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("instructors", {
      name: "Synthetic Instructor",
      slug: "instructor-a",
      isListed: true,
      oneOnOneInventory: 5,
      groupInventory: 0,
      updatedAt: 1,
    });
  });
}

test("applyInventoryChange dedupes transaction and payment aliases stored together", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t);

  const first = await t.mutation(internal.instructors.applyInventoryChange, {
    instructorSlug: "instructor-a",
    type: "oneOnOne",
    quantity: 1,
    changeType: "kajabi_purchase",
    source: "kajabi:txn:offer:tx-1",
    purchaseId: "kajabi:txn:offer:tx-1",
    purchaseAliases: [
      "kajabi:txn:offer:tx-1",
      "kajabi:pay:offer:pay-1",
    ],
  });
  expect(first).toEqual({ oldValue: 5, newValue: 4, alreadyApplied: false });

  const paymentOnly = await t.mutation(internal.instructors.applyInventoryChange, {
    instructorSlug: "instructor-a",
    type: "oneOnOne",
    quantity: 1,
    changeType: "kajabi_purchase",
    source: "kajabi:pay:offer:pay-1",
    purchaseId: "kajabi:pay:offer:pay-1",
    purchaseAliases: ["kajabi:pay:offer:pay-1"],
  });
  expect(paymentOnly).toEqual({ oldValue: 5, newValue: 4, alreadyApplied: true });

  const paymentFirst = await t.mutation(internal.instructors.applyInventoryChange, {
    instructorSlug: "instructor-a",
    type: "oneOnOne",
    quantity: 1,
    changeType: "kajabi_purchase",
    source: "kajabi:pay:offer:pay-2",
    purchaseId: "kajabi:pay:offer:pay-2",
    purchaseAliases: ["kajabi:pay:offer:pay-2"],
  });
  expect(paymentFirst).toEqual({ oldValue: 4, newValue: 3, alreadyApplied: false });
  const lateTransaction = await t.mutation(
    internal.instructors.applyInventoryChange,
    {
      instructorSlug: "instructor-a",
      type: "oneOnOne",
      quantity: 1,
      changeType: "kajabi_purchase",
      source: "kajabi:txn:offer:tx-2",
      purchaseId: "kajabi:txn:offer:tx-2",
      purchaseAliases: [
        "kajabi:txn:offer:tx-2",
        "kajabi:pay:offer:pay-2",
      ],
    },
  );
  expect(lateTransaction).toEqual({ oldValue: 4, newValue: 3, alreadyApplied: true });

  const state = await t.run(async (ctx) => {
    const logs = await ctx.db.query("inventoryChangeLog").collect();
    const aliases = await ctx.db.query("kajabiPurchaseAliases").collect();
    const instructor = await ctx.db
      .query("instructors")
      .withIndex("by_slug", (q) => q.eq("slug", "instructor-a"))
      .first();
    return { logs, aliases, inventory: instructor?.oneOnOneInventory };
  });
  expect(state.logs).toHaveLength(2);
  expect(state.aliases.map((row) => row.alias).sort()).toEqual([
    "kajabi:pay:offer:pay-1",
    "kajabi:pay:offer:pay-2",
    "kajabi:txn:offer:tx-1",
    "kajabi:txn:offer:tx-2",
  ]);
  expect(state.inventory).toBe(3);
});

test("applyInventoryChange checks legacy event-name/email keys atomically", async () => {
  const t = convexTest(schema, modules);
  await seedInstructor(t);
  const first = await t.mutation(internal.instructors.applyInventoryChange, {
    instructorSlug: "instructor-a",
    type: "oneOnOne",
    quantity: 1,
    changeType: "kajabi_purchase",
    source: "kajabi:purchase.created:offer:tx-1:buyer@example.com",
    purchaseId: "kajabi:purchase.created:offer:tx-1:buyer@example.com",
  });
  expect(first.alreadyApplied).toBe(false);
  const bridged = await t.mutation(internal.instructors.applyInventoryChange, {
    instructorSlug: "instructor-a",
    type: "oneOnOne",
    quantity: 1,
    changeType: "kajabi_purchase",
    source: "kajabi:txn:offer:tx-1",
    purchaseId: "kajabi:txn:offer:tx-1",
    purchaseAliases: ["kajabi:txn:offer:tx-1"],
    legacyPurchaseIds: [
      "kajabi:purchase.created:offer:tx-1:buyer@example.com",
    ],
  });
  expect(bridged).toEqual({ oldValue: 5, newValue: 4, alreadyApplied: true });
});
