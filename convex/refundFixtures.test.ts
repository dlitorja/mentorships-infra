/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFlag = process.env.TEST_FIXTURES_ENABLED;

beforeEach(() => {
  delete process.env.TEST_FIXTURES_ENABLED;
});

afterEach(() => {
  if (originalFlag === undefined) delete process.env.TEST_FIXTURES_ENABLED;
  else process.env.TEST_FIXTURES_ENABLED = originalFlag;
});

async function seedInstructor(
  t: ReturnType<typeof convexTest>,
  inventory = 3
) {
  return await t.run(async (ctx) =>
    ctx.db.insert("instructors", {
      name: "Fixture Instructor",
      oneOnOneInventory: inventory,
    })
  );
}

async function seedPack(
  t: ReturnType<typeof convexTest>,
  instructorId: Awaited<ReturnType<typeof seedInstructor>>,
  overrides: Record<string, unknown> = {}
) {
  return await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 2,
      purchasedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
      expiresAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
      status: "active",
      ...overrides,
    })
  );
}

test("fixtures are inert unless TEST_FIXTURES_ENABLED is true", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t);
  const packId = await seedPack(t, instructorId);

  await expect(
    t.mutation(internal.refundFixtures.depletePackForFixture, { packId })
  ).rejects.toThrow(/TEST_FIXTURES_ENABLED/);
  await expect(
    t.mutation(internal.refundFixtures.backdatePackExpiry, { packId })
  ).rejects.toThrow(/TEST_FIXTURES_ENABLED/);
});

test("deplete + backdate build the pre-sweep expired state", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 3);
  const packId = await seedPack(t, instructorId);

  const depleted = await t.mutation(
    internal.refundFixtures.depletePackForFixture,
    { packId }
  );
  expect(depleted.previous).toEqual({ remainingSessions: 2, status: "active" });

  await t.mutation(internal.refundFixtures.backdatePackExpiry, { packId });

  const state = await t.query(internal.refundFixtures.getRefundFixtureState, {
    packId,
  });
  expect(state?.pack.remainingSessions).toBe(0);
  expect(state?.pack.status).toBe("depleted");
  expect(state?.pack.expiresAt).toBeLessThan(Date.now());
  // The sweep has not run yet, so the real hold is still consumed.
  expect(state?.oneOnOneInventory).toBe(3);
  expect(state?.groupInventory).toBe(0);
});

test("A6 expires once, then a refund leaves inventory alone (end to end)", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 2);

  // A real purchase leaves a consumed hold; A6 returns that unit.
  const { packId, orderId, paymentId } = await t.run(async (ctx) => {
    const orderId = await ctx.db.insert("orders", {
      userId: "email:buyer@example.com",
      status: "paid",
      provider: "stripe",
      totalAmount: "5.00",
      currency: "usd",
    });
    const paymentId = await ctx.db.insert("payments", {
      orderId,
      provider: "stripe",
      providerPaymentId: "pi_fixture",
      amount: "5.00",
      currency: "usd",
      status: "completed",
    });
    await ctx.db.insert("inventoryHolds", {
      orderId,
      instructorId,
      mentorshipType: "oneOnOne",
      status: "consumed",
      expiresAt: Date.now() + 60 * 60 * 1000,
      createdAt: Date.now() - 60 * 60 * 1000,
      consumedAt: Date.now() - 30 * 60 * 1000,
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 2,
      purchasedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
      expiresAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
      status: "active",
      paymentId,
    });
    await ctx.db.insert("seatReservations", {
      instructorId,
      userId: "email:buyer@example.com",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    return { packId, orderId, paymentId };
  });
  expect(orderId).toBeTruthy();
  expect(paymentId).toBeTruthy();

  await t.mutation(internal.refundFixtures.depletePackForFixture, { packId });
  await t.mutation(internal.refundFixtures.backdatePackExpiry, { packId });
  await t.action(internal.sessions.checkSeatExpiration, {});

  const afterExpiry = await t.query(
    internal.refundFixtures.getRefundFixtureState,
    { packId }
  );
  expect(afterExpiry?.pack.status).toBe("expired");
  expect(afterExpiry?.seat?.status).toBe("released");
  // The consumed hold's unit is returned exactly once.
  expect(afterExpiry?.oneOnOneInventory).toBe(3);

  const first = await t.mutation(internal.sessionPacks.closeOutRefund, {
    sessionPackId: packId,
  });
  expect(first).toMatchObject({
    inventoryRestored: false,
    reason: "expired_seat_already_released",
  });
  const second = await t.mutation(internal.sessionPacks.closeOutRefund, {
    sessionPackId: packId,
  });
  expect(second).toMatchObject({ alreadyClosed: true, inventoryRestored: false });

  const afterRefund = await t.query(
    internal.refundFixtures.getRefundFixtureState,
    { packId }
  );
  expect(afterRefund?.oneOnOneInventory).toBe(3);
  expect(afterRefund?.pack.status).toBe("refunded");
});

test("findFixturePacks resolves the guest purchase by email", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 5);
  const packId = await seedPack(t, instructorId);

  const packs = await t.query(internal.refundFixtures.findFixturePacks, {
    email: "Buyer@Example.com",
  });

  expect(packs).toHaveLength(1);
  expect(packs[0]).toMatchObject({
    packId,
    userId: "email:buyer@example.com",
    status: "active",
    oneOnOneInventory: 5,
    groupInventory: 0,
  });
});

test("deplete refuses a pack with a scheduled session", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 1);
  const packId = await seedPack(t, instructorId);

  await t.run(async (ctx) => {
    await ctx.db.insert("sessions", {
      instructorId,
      studentId: "email:buyer@example.com",
      sessionPackId: packId,
      scheduledAt: Date.now() + 24 * 60 * 60 * 1000,
      status: "scheduled",
      recordingConsent: false,
    });
  });

  await expect(
    t.mutation(internal.refundFixtures.depletePackForFixture, { packId })
  ).rejects.toThrow(/scheduled sessions/);
});

test("snapshots report the group inventory for a group purchase", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await t.run(async (ctx) =>
    ctx.db.insert("instructors", {
      name: "Group Instructor",
      oneOnOneInventory: 1,
      groupInventory: 2,
    })
  );
  const packId = await seedPack(t, instructorId, {
    mentorshipType: "group",
  });

  const packs = await t.query(internal.refundFixtures.findFixturePacks, {
    email: "buyer@example.com",
  });
  expect(packs[0]).toMatchObject({
    mentorshipType: "group",
    oneOnOneInventory: 1,
    groupInventory: 2,
  });

  const state = await t.query(internal.refundFixtures.getRefundFixtureState, {
    packId,
  });
  expect(state).toMatchObject({
    oneOnOneInventory: 1,
    groupInventory: 2,
  });
  expect(state?.pack.mentorshipType).toBe("group");
});

test("fixtures refuse an already refunded pack", async () => {
  process.env.TEST_FIXTURES_ENABLED = "true";
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t, 1);
  const packId = await seedPack(t, instructorId, {
    remainingSessions: 0,
    status: "refunded",
    refundClosedAt: Date.now(),
  });

  await expect(
    t.mutation(internal.refundFixtures.depletePackForFixture, { packId })
  ).rejects.toThrow(/already refunded/);
  await expect(
    t.mutation(internal.refundFixtures.backdatePackExpiry, { packId })
  ).rejects.toThrow(/already refunded/);
});
