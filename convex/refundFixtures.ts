import { internalMutation, internalQuery } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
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
 *
 * HUC-194 adds `createAccessReviewPackFixture`, which builds the *other*
 * shape the UI must handle: an **active pack past its access-review date with
 * sessions remaining**. Unlike the HUC-188 helpers it does not need a
 * purchase — there is no refund to run — so it creates the pack, the active
 * seat and the mentorship workspace directly for an existing staging test
 * buyer. Call it twice to reset the same fixture (the workspace name is the
 * marker).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Marker for the HUC-194 fixture workspace so repeat runs reset it. */
const ACCESS_REVIEW_FIXTURE_WORKSPACE_NAME = "HUC-194 access-review fixture";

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

/**
 * HUC-194 fixture — a staging pack past its access-review date with sessions
 * left (the HUC-195 shape), for verifying the student-facing labels/copy and
 * that the pack stays bookable.
 *
 * - `expiresAt` is moved `daysPastReview` days into the past, but the pack
 *   stays `active` with `sessions` remaining (4/4 by default), so no "Expired"
 *   label and no dead forfeiting mutation should fire.
 * - `markNotified: true` (default) stamps `accessReviewNotifiedAt` so the
 *   15-minute access-review cron does not email the test buyer while the
 *   fixture is being checked. Pass `false` to exercise the notice path.
 * - Creates exactly one `seatReservations` row and one `workspaces` row so the
 *   pack is bookable (`resolveWorkspaceForNewSession` resolves through the
 *   seat).
 * - Booking slots come from Google Calendar. With no `instructorId` it picks a
 *   connected instructor and fails loudly if none is connected; with an
 *   explicit instructor that has no calendar it still creates the pack but
 *   returns `calendarConnected: false` plus a warning, because the label/state
 *   checks work while the calendar will show no slots.
 * - `create` always adds a new pack. To re-run in place, pass the returned
 *   `packId` to `resetAccessReviewPackFixture` (it refuses purchased packs).
 *
 * Requires `TEST_FIXTURES_ENABLED=true` in the target deployment. Staging only.
 */
export const createAccessReviewPackFixture = internalMutation({
  args: {
    /** Existing staging test buyer (users.email). Never a real customer. */
    email: v.string(),
    instructorId: v.optional(v.id("instructors")),
    sessions: v.optional(v.number()),
    daysPastReview: v.optional(v.number()),
    markNotified: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    assertFixturesEnabled();

    const email = args.email.trim().toLowerCase();
    if (!email.includes("@")) {
      throw new Error("Pass the staging test buyer's email address");
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email))
      .first();
    if (!user || user.deletedAt !== undefined) {
      throw new Error(
        `No active users row for ${email}; use an existing staging test buyer (the fixture will not invent a customer)`
      );
    }

    const sessions = Math.max(1, Math.floor(args.sessions ?? 4));
    const daysPastReview = Math.max(1, Math.floor(args.daysPastReview ?? 3));
    const markNotified = args.markNotified ?? true;
    const now = Date.now();
    const expiresAt = now - daysPastReview * DAY_MS;
    const purchasedAt = now - 30 * DAY_MS;

    const instructors = await ctx.db
      .query("instructors")
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .collect();
    // Calendar availability (and therefore booking) is Google-backed: a pack
    // whose instructor has no calendar connected renders but offers no slots.
    // Prefer a connected instructor when the caller does not name one.
    const hasCalendar = (candidate: (typeof instructors)[number]) =>
      Boolean(candidate.googleCalendarId && candidate.googleRefreshToken);

    const instructor = args.instructorId
      ? instructors.find((candidate) => candidate._id === args.instructorId)
      : instructors.find(hasCalendar);
    if (!instructor) {
      if (args.instructorId) throw new Error("Instructor not found");
      throw new Error(
        "No active instructor has a connected Google Calendar; pass instructorId explicitly for a label-only fixture"
      );
    }
    const instructorId = instructor._id;
    const calendarConnected = hasCalendar(instructor);

    const base = {
      userId: user.userId,
      clerkId: user.clerkId,
      email: user.email,
      instructorId,
      instructorName: instructor.name ?? null,
      calendarConnected,
      warning: calendarConnected
        ? null
        : "Instructor has no Google Calendar connected, so the calendar will show no bookable slots; the label/state checks still work.",
      sessions,
      remainingSessions: sessions,
      expiresAt,
      daysPastReview,
      markNotified,
    };

    const packId = await ctx.db.insert("sessionPacks", {
      userId: user.userId,
      instructorId,
      totalSessions: sessions,
      remainingSessions: sessions,
      purchasedAt,
      expiresAt,
      status: "active",
      accessReviewNotifiedAt: markNotified ? now : undefined,
      accessReviewNoticeLastAttemptAt: markNotified ? now : undefined,
    });
    const seatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: user.userId,
      sessionPackId: packId,
      seatExpiresAt: expiresAt,
      status: "active",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: ACCESS_REVIEW_FIXTURE_WORKSPACE_NAME,
      ownerId: user.userId,
      instructorId,
      seatReservationId: seatId,
      isPublic: false,
      type: "mentorship",
      studentImageCount: 0,
      instructorImageCount: 0,
    });

    return { ...base, packId, seatId, workspaceId };
  },
});

/**
 * Resets an **existing** access-review fixture pack in place (same pack, seat
 * and workspace) so the same buyer can be re-checked without new rows.
 *
 * Safety: the pack must still be the fixture's own. A purchased pack (one with
 * a `paymentId`) is refused, as is a pack whose seat no longer links to the
 * `HUC-194 access-review fixture` workspace — so a later staging purchase that
 * reuses the workspace can never be overwritten by a fixture reset. Pass the
 * `packId` returned by `createAccessReviewPackFixture`.
 */
export const resetAccessReviewPackFixture = internalMutation({
  args: {
    packId: v.id("sessionPacks"),
    sessions: v.optional(v.number()),
    daysPastReview: v.optional(v.number()),
    markNotified: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    assertFixturesEnabled();

    const pack = await ctx.db.get(args.packId);
    if (!pack) throw new Error("Session pack not found");
    if (pack.paymentId !== undefined) {
      throw new Error(
        "Refusing to reset a purchased pack (it has a paymentId); create a new fixture instead"
      );
    }

    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
      .first();
    if (!seat) throw new Error("Fixture pack has no seat reservation");
    const workspace = await ctx.db
      .query("workspaces")
      .withIndex("by_seatReservationId", (q) => q.eq("seatReservationId", seat._id))
      .first();
    if (
      !workspace ||
      workspace.name !== ACCESS_REVIEW_FIXTURE_WORKSPACE_NAME ||
      workspace.ownerId !== pack.userId ||
      workspace.instructorId !== pack.instructorId
    ) {
      throw new Error(
        "Refusing to reset: the pack no longer links to the HUC-194 fixture workspace"
      );
    }

    const sessions = Math.max(1, Math.floor(args.sessions ?? 4));
    const daysPastReview = Math.max(1, Math.floor(args.daysPastReview ?? 3));
    const markNotified = args.markNotified ?? true;
    const now = Date.now();
    const expiresAt = now - daysPastReview * DAY_MS;

    await ctx.db.patch(pack._id, {
      totalSessions: sessions,
      remainingSessions: sessions,
      purchasedAt: now - 30 * DAY_MS,
      expiresAt,
      status: "active",
      refundClosedAt: undefined,
      deletedAt: undefined,
      accessReviewNotifiedAt: markNotified ? now : undefined,
      accessReviewNoticeClaimedAt: undefined,
      accessReviewNoticeLastAttemptAt: markNotified ? now : undefined,
      lastSessionAt: undefined,
    });
    await ctx.db.patch(seat._id, {
      status: "active",
      seatExpiresAt: expiresAt,
      gracePeriodEndsAt: undefined,
      finalWarningNotificationSentAt: undefined,
    });
    await ctx.db.patch(workspace._id, {
      endedAt: undefined,
      deletedAt: undefined,
      archivedAt: undefined,
      archivedBy: undefined,
      type: "mentorship",
    });

    const instructor = await ctx.db.get(pack.instructorId);
    const calendarConnected = Boolean(
      instructor?.googleCalendarId && instructor?.googleRefreshToken
    );
    return {
      packId: pack._id,
      seatId: seat._id,
      workspaceId: workspace._id,
      userId: pack.userId,
      instructorId: pack.instructorId,
      instructorName: instructor?.name ?? null,
      calendarConnected,
      warning: calendarConnected
        ? null
        : "Instructor has no Google Calendar connected, so the calendar will show no bookable slots; the label/state checks still work.",
      sessions,
      remainingSessions: sessions,
      expiresAt,
      daysPastReview,
      markNotified,
    };
  },
});
