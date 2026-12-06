import { internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";

/**
 * HUC-188 fixture tooling — **staging/tests only**.
 *
 * The W1b refund close-out has one path the Admin UI cannot reach: a pack that
 * expired through the A6 path (seat already released, inventory already
 * returned) and is then refunded. There is no "expire" control, and the dead
 * forfeiting mutations produce the wrong state.
 *
 * These helpers operate on a **real test-mode purchase**, so the Admin refund
 * still has an order and payment to work with:
 *
 *   1. buy a $5 test product on staging (test Stripe);
 *   2. `depletePackForFixture` → zero sessions, `depleted`;
 *   3. `backdatePackExpiry` → access date in the past;
 *   4. run `check-seat-expiration` → A6 releases the seat, sets `expired`,
 *      returns the inventory unit through the real hold;
 *   5. refund in Admin → close-out must not move inventory again.
 *
 * Internal (CLI/deploy-key only) and inert unless `TEST_FIXTURES_ENABLED` is
 * `"true"` in that Convex deployment. See `docs/runbooks/refund-fixture.md`.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

function assertFixturesEnabled(): void {
  if (process.env.TEST_FIXTURES_ENABLED !== "true") {
    throw new Error(
      "TEST_FIXTURES_ENABLED is not true in this Convex deployment; refusing to touch fixture data"
    );
  }
}

/**
 * Marks a real test pack as fully used so the hourly expiry sweep will process
 * it. Refuses refunded packs and packs with scheduled sessions (the sweep would
 * skip those anyway).
 */
export const depletePackForFixture = internalMutation({
  args: { packId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    assertFixturesEnabled();

    const pack = await ctx.db.get(args.packId);
    if (!pack) throw new Error("Session pack not found");
    if (pack.status === "refunded" || pack.refundClosedAt !== undefined) {
      throw new Error("Pack is already refunded");
    }

    const scheduled = await ctx.db
      .query("sessions")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
      .collect();
    if (scheduled.some((session) => session.status === "scheduled")) {
      throw new Error(
        "Pack has scheduled sessions; the expiry sweep would skip it. Cancel or complete them first"
      );
    }

    const previous = {
      remainingSessions: pack.remainingSessions,
      status: pack.status,
    };
    await ctx.db.patch(pack._id, {
      remainingSessions: 0,
      status: "depleted",
    });
    return { packId: pack._id, previous };
  },
});

/**
 * Moves the pack's access date into the past without touching financial fields.
 * The hourly sweep then expires it through the normal path.
 */
export const backdatePackExpiry = internalMutation({
  args: {
    packId: v.id("sessionPacks"),
    expiredAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    assertFixturesEnabled();

    const pack = await ctx.db.get(args.packId);
    if (!pack) throw new Error("Session pack not found");
    if (pack.status === "refunded" || pack.refundClosedAt !== undefined) {
      throw new Error("Pack is already refunded");
    }

    const expiredAt = args.expiredAt ?? Date.now() - DAY_MS;
    const previous = pack.expiresAt ?? null;
    await ctx.db.patch(pack._id, { expiresAt: expiredAt });
    return { packId: pack._id, previousExpiresAt: previous, expiresAt: expiredAt };
  },
});

/**
 * Finds the test purchase's pack by email (guest `email:<address>` or a signed-in
 * user row with that email), plus the instructor's current inventory, so the
 * runbook can record the before/after without opening the Convex dashboard.
 */
export const findFixturePacks = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const email = args.email.trim().toLowerCase();
    if (!email.includes("@")) return [];

    const user = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();

    const userIds = new Set<string>([`email:${email}`]);
    if (user?.userId) userIds.add(user.userId);
    if (user?.clerkId) userIds.add(user.clerkId);

    const packs = [];
    for (const userId of userIds) {
      packs.push(
        ...(await ctx.db
          .query("sessionPacks")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect())
      );
    }

    return await Promise.all(
      packs.map(async (pack) => {
        const instructor = await ctx.db.get(pack.instructorId);
        return {
          packId: pack._id,
          userId: pack.userId,
          status: pack.status,
          totalSessions: pack.totalSessions,
          remainingSessions: pack.remainingSessions,
          purchasedAt: pack.purchasedAt,
          expiresAt: pack.expiresAt ?? null,
          refundClosedAt: pack.refundClosedAt ?? null,
          mentorshipType: pack.mentorshipType ?? null,
          instructorId: pack.instructorId,
          instructorName: instructor?.name ?? null,
          oneOnOneInventory: instructor?.oneOnOneInventory ?? 0,
          groupInventory: instructor?.groupInventory ?? 0,
        };
      })
    );
  },
});

/** Read-only snapshot for before/after assertions in the runbook. */
export const getRefundFixtureState = internalQuery({
  args: { packId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const pack = await ctx.db.get(args.packId);
    if (!pack) return null;

    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
      .first();
    const workspaces = seat
      ? await ctx.db
          .query("workspaces")
          .withIndex("by_seatReservationId", (q) =>
            q.eq("seatReservationId", seat._id)
          )
          .collect()
      : [];
    const instructor = await ctx.db.get(pack.instructorId);

    return {
      pack: {
        status: pack.status,
        totalSessions: pack.totalSessions,
        remainingSessions: pack.remainingSessions,
        purchasedAt: pack.purchasedAt,
        expiresAt: pack.expiresAt ?? null,
        refundClosedAt: pack.refundClosedAt ?? null,
        carriedSessions: pack.carriedSessions ?? 0,
        rolledIntoPackId: pack.rolledIntoPackId ?? null,
        mentorshipType: pack.mentorshipType ?? null,
      },
      seat: seat
        ? {
            id: seat._id,
            status: seat.status,
            seatExpiresAt: seat.seatExpiresAt,
            gracePeriodEndsAt: seat.gracePeriodEndsAt ?? null,
          }
        : null,
      workspaceCount: workspaces.length,
      activeWorkspaceCount: workspaces.filter(
        (workspace) =>
          workspace.endedAt === undefined && workspace.deletedAt === undefined
      ).length,
      oneOnOneInventory: instructor?.oneOnOneInventory ?? 0,
      groupInventory: instructor?.groupInventory ?? 0,
    };
  },
});
