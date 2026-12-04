import { query, mutation, internalMutation, internalAction, internalQuery } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { resolveActiveWorkspaceForPair } from "./workspaces";
import { releaseSeatCore } from "./lib/seatLifecycle";

/**
 * Reads the caller's private alias for a workspace, returning `null`
 * when no alias row exists (or it is blank). Unlike
 * `resolveWorkspaceDisplayName`, this does NOT fall back to
 * `workspaces.name` — dashboard rows render a fallback chain of
 * alias → student name → student email, so they need to know whether
 * the workspace was actually renamed.
 */
async function resolveWorkspaceAlias(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  userId: string
): Promise<string | null> {
  const aliasRow = await ctx.db
    .query("workspaceAliases")
    .withIndex("by_workspaceId_userId", (q) =>
      q.eq("workspaceId", workspaceId).eq("userId", userId)
    )
    .first();
  return aliasRow?.alias?.trim() || null;
}



/** Returns a seat reservation by its ID, or null if unauthenticated. */
export const getSeatReservationById = query({
  args: { id: v.id("seatReservations") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Returns the seat reservation matching a given session pack ID, or null if unauthenticated. */
export const getSeatReservationBySessionPack = query({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();
  },
});

/**
 * Identity-free lookup for the `CONVEX_HTTP_KEY`-gated
 * `/seat-reservations/get-by-session-pack` endpoint (platform checkout
 * workers).
 */
export const getSeatReservationBySessionPackInternal = internalQuery({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();
  },
});

/** Returns all seat reservations for a given user ID. */
export const getUserSeatReservations = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
  },
});

/** Returns all seat reservations for a given instructor ID. */
export const getInstructorSeatReservations = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns all active seat reservations for a given instructor ID with student details. */
export const getInstructorActiveSeats = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || instructor.userId !== user.subject) {
      return [];
    }

    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_instructorId_status", (q) =>
        q.eq("instructorId", args.instructorId).eq("status", "active")
      )
      .collect();

    return Promise.all(
      seats.map(async (seat) => {
        const student = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", seat.userId))
          .first();
        return {
          ...seat,
          studentEmail: student?.email ?? null,
          studentFirstName: student?.firstName ?? null,
          studentLastName: student?.lastName ?? null,
        };
      })
    );
  },
});

/** Returns active students for an instructor with session pack counts. */
export const getInstructorStudentsWithRemainingSessions = query({
  args: {
    instructorId: v.id("instructors"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor || instructor.userId !== user.subject) {
      return [];
    }

    const limit = args.limit ?? 100;

    const [activeSeats, graceSeats] = await Promise.all([
      ctx.db
        .query("seatReservations")
        .withIndex("by_instructorId_status", (q) =>
          q.eq("instructorId", args.instructorId).eq("status", "active")
        )
        .collect(),
      ctx.db
        .query("seatReservations")
        .withIndex("by_instructorId_status", (q) =>
          q.eq("instructorId", args.instructorId).eq("status", "grace")
        )
        .collect(),
    ]);
    const seats = [...activeSeats, ...graceSeats];
    const activeSeatReservationIds = new Set(seats.map((seat) => seat._id));

    const sessionPacks = await Promise.all(
      seats.map((seat) => ctx.db.get(seat.sessionPackId))
    );
    const sessionPackById = new Map(
      sessionPacks
        .filter((pack): pack is NonNullable<typeof pack> => pack !== null && !pack.deletedAt)
        .map((pack) => [pack._id, pack])
    );

    const seatRows = await Promise.all(
      seats.map(async (seat) => {
        const student = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", seat.userId))
          .first();
        const sessionPack = sessionPackById.get(seat.sessionPackId);

        return {
          userId: seat.userId,
          seatId: seat._id,
          workspaceId: null,
          sessionPackId: seat.sessionPackId,
          isAggregate: false,
          hasSessionPack: sessionPack !== undefined,
          studentEmail: student?.email ?? null,
          studentFirstName: student?.firstName ?? null,
          studentLastName: student?.lastName ?? null,
          totalSessions: sessionPack?.totalSessions ?? 0,
          remainingSessions: sessionPack?.remainingSessions ?? 0,
          expiresAt: sessionPack?.expiresAt ?? seat.seatExpiresAt,
          status: seat.status as "active" | "grace",
        };
      })
    );

    const seatRowByUserId = new Map<string, (typeof seatRows)[number]>();
    for (const row of seatRows) {
      const existing = seatRowByUserId.get(row.userId);
      if (!existing) {
        seatRowByUserId.set(row.userId, row);
        continue;
      }

      const isAggregate = existing.hasSessionPack && row.hasSessionPack;
      // Pick the first pack's ID as the merged sessionPackId so the field
      // stays non-null and typed correctly. Consumers that mutate via
      // sessionPackId must check isAggregate first and handle the multi-pack
      // case explicitly rather than silently patching only one of the
      // underlying packs.
      const mergedSessionPackId: Id<"sessionPacks"> = existing.hasSessionPack
        ? existing.sessionPackId
        : row.sessionPackId;

      seatRowByUserId.set(row.userId, {
        ...existing,
        sessionPackId: mergedSessionPackId,
        isAggregate,
        hasSessionPack: existing.hasSessionPack || row.hasSessionPack,
        totalSessions: existing.totalSessions + row.totalSessions,
        remainingSessions: existing.remainingSessions + row.remainingSessions,
        expiresAt:
          existing.expiresAt && row.expiresAt
            ? Math.min(existing.expiresAt, row.expiresAt)
            : existing.expiresAt ?? row.expiresAt,
        status: existing.status === "active" || row.status === "active" ? "active" : "grace",
      });
    }

    const dedupedSeatRows = Array.from(seatRowByUserId.values());

    const workspaceByUserId = new Map<string, Id<"workspaces"> | null>();
    await Promise.all(
      dedupedSeatRows.map(async (row) => {
        const workspace = await resolveActiveWorkspaceForPair(ctx, {
          instructorId: args.instructorId,
          studentUserId: row.userId,
        });
        workspaceByUserId.set(row.userId, workspace?._id ?? null);
      })
    );

    const dedupedSeatRowsWithWorkspace = await Promise.all(
      dedupedSeatRows.map(async (row) => {
        const workspaceId = workspaceByUserId.get(row.userId) ?? null;
        return {
          ...row,
          workspaceId,
          // Per-user workspace alias for this instructor. The
          // dashboard headline prefers alias → student name →
          // student email; `null` here means "not renamed".
          workspaceAlias: workspaceId
            ? await resolveWorkspaceAlias(ctx, workspaceId, user.subject)
            : null,
        };
      })
    );

    // PR archive-gating: drop a seat row whose ONLY non-deleted
    // workspace pair for this instructor is archived (the
    // `resolveActiveWorkspaceForPair` lookup above returns `null`
    // for an archived pair, so `workspaceByUserId.get(row.userId) ===
    // null` could be either "no pair" or "only-archived pair").
    // The student is then promoted to the Archived Mentorships
    // card — the instructor dashboard's "Active Mentorships"
    // card is the active-only surface, so a student whose only
    // workspace is archived should not double-list.
    // Greptile round-4 #2: reuse the `by_instructorId_deletedAt`
    // read for both the archive-only classifier (this block) and
    // the workspace-only loop (below). We need exactly the same
    // set of rows in both places — non-deleted instructor
    // workspaces — so a single `by_instructorId_deletedAt` read
    // back-feeds both buckets. The deletedAt post-filter is the
    // only constraint either path needs; the workspace-only loop
    // already excludes deleted rows in its downstream consumers.
    const workspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_instructorId_deletedAt", (q) =>
        q.eq("instructorId", args.instructorId).eq("deletedAt", undefined)
      )
      .collect();
    const studentWorkplacesByUserId = new Map<string, typeof workspaces>();
    for (const ws of workspaces) {
      const bucket = studentWorkplacesByUserId.get(ws.ownerId) ?? [];
      bucket.push(ws);
      studentWorkplacesByUserId.set(ws.ownerId, bucket);
    }
    const archiveOnlyStudentIds = new Set<string>();
    for (const row of dedupedSeatRowsWithWorkspace) {
      if (row.workspaceId !== null) continue; // has an active pair, keep
      const candidates = studentWorkplacesByUserId.get(row.userId);
      if (!candidates || candidates.length === 0) continue; // no pair at all
      const hasActivePair = candidates.some(
        (w) =>
          w.archivedAt === undefined &&
          (w.type === undefined || w.type === "mentorship")
      );
      if (!hasActivePair) {
        archiveOnlyStudentIds.add(row.userId);
      }
    }
    const dedupedSeatRowsVisible = dedupedSeatRowsWithWorkspace.filter(
      (row) => !archiveOnlyStudentIds.has(row.userId)
    );

    const userIdsWithSeats = new Set(dedupedSeatRowsVisible.map((row) => row.userId));
    // (workspaces already loaded above — see Greptile round-4 #2)

    const workspaceByOwnerId = new Map<string, (typeof workspaces)[number]>();
    for (const workspace of workspaces) {
      // Skip workspaces that mirror an active seat — the seat row already
      // covers them and showing both would double-count the student. But
      // do NOT skip workspaces whose seatReservationId points at a
      // released/expired seat, otherwise a student who transitions from
      // seat to workspace would silently fall off the dashboard.
      //
      // PR archive-gating: also skip archived workspaces since they live
      // on the Archived Mentorships card and would otherwise double-list
      // the same student.
      if (
        workspace.endedAt ||
        workspace.archivedAt !== undefined ||
        (workspace.seatReservationId !== undefined &&
          activeSeatReservationIds.has(workspace.seatReservationId)) ||
        (workspace.type !== undefined && workspace.type !== "mentorship") ||
        userIdsWithSeats.has(workspace.ownerId)
      ) {
        continue;
      }

      const existing = workspaceByOwnerId.get(workspace.ownerId);
      if (!existing || workspace._creationTime > existing._creationTime) {
        workspaceByOwnerId.set(workspace.ownerId, workspace);
      }
    }

    const workspaceOwners = Array.from(workspaceByOwnerId.keys());
    const activePacksByOwner = await Promise.all(
      workspaceOwners.map(async (userId) => {
        // Take the single most recent active, non-deleted pack for this
        // user/instructor pair. .filter() is applied per entry scanned in
        // .order("desc") order, so .take(1) returns the first pack that
        // passes the filter — i.e. the latest non-deleted one — even if
        // there are many soft-deleted packs ahead of it in history.
        const latest = await ctx.db
          .query("sessionPacks")
          .withIndex("by_userId_instructorId_status", (q) =>
            q.eq("userId", userId).eq("instructorId", args.instructorId).eq("status", "active")
          )
          .filter((q) => q.eq(q.field("deletedAt"), undefined))
          .order("desc")
          .first();
        return {
          userId,
          sessionPack: latest ?? null,
        };
      })
    );
    const latestActivePackByUserId = new Map(
      activePacksByOwner.map(({ userId, sessionPack }) => [userId, sessionPack])
    );

    const workspaceOwnerUsers = await Promise.all(
      workspaceOwners.map((ownerId) =>
        ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", ownerId))
          .first()
      )
    );
    const userByOwnerId = new Map(
      workspaceOwners.map((ownerId, index) => [ownerId, workspaceOwnerUsers[index]])
    );

    const workspaceRows = await Promise.all(
      Array.from(workspaceByOwnerId.values()).map(async (workspace) => {
        const student = userByOwnerId.get(workspace.ownerId) ?? null;
        const sessionPack =
          latestActivePackByUserId.get(workspace.ownerId) ?? null;

        return {
          userId: workspace.ownerId,
          seatId: null,
          workspaceId: workspace._id,
          workspaceAlias: await resolveWorkspaceAlias(
            ctx,
            workspace._id,
            user.subject
          ),
          sessionPackId: sessionPack?._id ?? null,
          isAggregate: false,
          hasSessionPack: sessionPack !== null,
          studentEmail: student?.email ?? null,
          studentFirstName: student?.firstName ?? null,
          studentLastName: student?.lastName ?? null,
          totalSessions: sessionPack?.totalSessions ?? 0,
          remainingSessions: sessionPack?.remainingSessions ?? 0,
          expiresAt: sessionPack?.expiresAt ?? null,
          status: "workspace" as const,
        };
      })
    );

    return [...dedupedSeatRowsVisible, ...workspaceRows]
      .sort((a, b) => {
        // Workspace-only rows are a background state, not urgent — push them to
        // the end so they don't interleave with seat-based students who are
        // genuinely running low. Within each group, sort by remaining sessions
        // ascending so the most-urgent rows surface first.
        const aIsWorkspace = a.status === "workspace";
        const bIsWorkspace = b.status === "workspace";
        if (aIsWorkspace !== bIsWorkspace) {
          return aIsWorkspace ? 1 : -1;
        }
        if (a.remainingSessions !== b.remainingSessions) {
          return a.remainingSessions - b.remainingSessions;
        }
        const aExpires = a.expiresAt ?? Number.POSITIVE_INFINITY;
        const bExpires = b.expiresAt ?? Number.POSITIVE_INFINITY;
        if (aExpires === bExpires) return 0;
        return aExpires - bExpires;
      })
      .slice(0, limit);
  },
});

/** Returns the seat reservation for a specific user-instructor pair, or null if unauthenticated. */
export const getUserInstructorSeat = query({
  args: { userId: v.string(), instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_userId_instructorId", (q) =>
        q.eq("userId", args.userId).eq("instructorId", args.instructorId)
      )
      .first();
  },
});

/**
 * Links a seat to the pair's existing workspace (preferring continuity across
 * renewals) or creates one. Split out of `createSeatReservation` so the
 * idempotent re-entry path can repair a seat whose workspace is missing.
 */
async function ensureSeatWorkspace(
  ctx: MutationCtx,
  args: {
    instructorId: Id<"instructors">;
    userId: string;
  },
  seatId: Id<"seatReservations">,
): Promise<void> {
  const seat = await ctx.db.get(seatId);
  // A released seat belongs to a refunded or rolled-over pack. Recovery must
  // not revive its workspace, and must not steal a link from a live seat.
  if (!seat || seat.status === "released") return;

  // If this seat already has a workspace, never create a second one. The
  // linked row may be archived (the student hid it) or its owner may have
  // changed; both are deliberate, so leave them alone. Only a soft-deleted
  // row counts as "missing".
  const linkedRows = await ctx.db
    .query("workspaces")
    .withIndex("by_seatReservationId", (q) =>
      q.eq("seatReservationId", seatId)
    )
    .collect();
  const linked = linkedRows.find((workspace) => workspace.deletedAt === undefined);

  if (linked) {
    if (linked.archivedAt === undefined && linked.endedAt !== undefined) {
      await ctx.db.patch(linked._id, { endedAt: undefined });
    }
    return;
  }

  const pairWorkspaces = await ctx.db
    .query("workspaces")
    .withIndex("by_instructorId_ownerId", (q) =>
      q.eq("instructorId", args.instructorId).eq("ownerId", args.userId)
    )
    .collect();

  const reusableWorkspace = pairWorkspaces
    .filter(
      (workspace) =>
        workspace.deletedAt === undefined &&
        workspace.archivedAt === undefined &&
        (workspace.type === undefined || workspace.type === "mentorship")
    )
    .sort((a, b) => (b._creationTime ?? 0) - (a._creationTime ?? 0))[0];

  if (reusableWorkspace) {
    // Do not take a workspace from a newer live seat. This is the recovery
    // case: pack A was rolled into pack B, B owns the shared workspace, and a
    // re-send of A must not point it back at A's released seat (a later
    // release of B would then find nothing to close).
    if (
      reusableWorkspace.seatReservationId &&
      reusableWorkspace.seatReservationId !== seatId
    ) {
      const currentSeat = await ctx.db.get(
        reusableWorkspace.seatReservationId,
      );
      if (
        currentSeat &&
        currentSeat.status !== "released" &&
        currentSeat._creationTime > seat._creationTime
      ) {
        return;
      }
    }

    await ctx.db.patch(reusableWorkspace._id, {
      seatReservationId: seatId,
      endedAt: undefined,
    });
    return;
  }

  const instructor = await ctx.db.get(args.instructorId);
  if (!instructor) {
    throw new Error("Instructor not found");
  }

  await ctx.db.insert("workspaces", {
    name: `Mentorship Workspace`,
    description: `Workspace for mentorship with ${instructor.userId}`,
    ownerId: args.userId,
    instructorId: args.instructorId,
    isPublic: false,
    seatReservationId: seatId,
    studentImageCount: 0,
    instructorImageCount: 0,
  });
}

/** Creates a new seat reservation and associated workspace, returning both IDs. */
export const createSeatReservation = internalMutation({
  args: {
    instructorId: v.id("instructors"),
    userId: v.string(),
    sessionPackId: v.id("sessionPacks"),
    seatExpiresAt: v.number(),
    gracePeriodEndsAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("active"), v.literal("grace"), v.literal("released"))),
  },
  handler: async (ctx, args) => {
    // Same race as pack creation: a refund between the pack step and this one
    // would close a pack that has no seat, then this mutation would attach a
    // seat to a refunded pack. Refuse in the same transaction.
    const pack = await ctx.db.get(args.sessionPackId);
    if (!pack) throw new Error("Session pack not found");
    if (pack.status === "refunded" || pack.refundClosedAt !== undefined) {
      throw new Error(
        "Session pack was closed by a refund; refusing to reserve a seat",
      );
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      throw new Error("Instructor not found");
    }

    const existing = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();

    if (existing) {
      // Fulfilment is retried (admin recovery, duplicate webhook, a worker
      // retry after a later step failed). A second seat for the same pack is
      // never correct, and throwing here made recovery a deterministic 500:
      // the worker's fallback only recognises the legacy error string, which
      // the HTTP transport does not preserve. Return the seat and repair its
      // workspace link instead.
      await ensureSeatWorkspace(
        ctx,
        { instructorId: args.instructorId, userId: args.userId },
        existing._id,
      );
      return existing;
    }

    const seatId = await ctx.db.insert("seatReservations", {
      ...args,
      status: args.status ?? "active",
    });

    const seatReservation = await ctx.db.get(seatId);

    // Reuse the pair's existing workspace instead of starting a new one.
    //
    // A full refund releases the seat and ends the workspace, but the student
    // often comes back (travel, a break, a later renewal). Creating a fresh
    // workspace on every pack split the relationship: chat history, notes,
    // files, and recordings stayed behind in an ended workspace the student
    // could no longer post in. Reusing it keeps continuity and avoids orphan
    // rows for the same student + instructor pair.
    //
    // Skip archived workspaces: the student deliberately hid that one, so
    // resurfacing it on a re-purchase would override their choice.
    await ensureSeatWorkspace(
      ctx,
      { instructorId: args.instructorId, userId: args.userId },
      seatId,
    );

    return seatReservation;
  },
});

/** Updates the expiration, grace period, notification status, or status of an existing seat reservation. */
export const updateSeatReservation = internalMutation({
  args: {
    id: v.id("seatReservations"),
    seatExpiresAt: v.optional(v.number()),
    gracePeriodEndsAt: v.optional(v.number()),
    finalWarningNotificationSentAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("active"), v.literal("grace"), v.literal("released"))),
  },
  handler: async (ctx, args) => {
    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/**
 * Releases a seat and ends every workspace linked to it. Shared by the
 * id-keyed and pack-keyed release mutations so both produce the same end
 * state (status `released` + `workspaces.endedAt`).
 *
 * Refunds call the pack-keyed variant: a refunded pack must free the seat
 * and close the workspace, which the admin refund path previously never did.
 */
// The seat-release implementation lives in `lib/seatLifecycle.ts` so every
// lifecycle (sweep, admin close, rollover, refund) returns inventory exactly
// once. This wrapper preserves the original return shape.
async function releaseSeatImpl(
  ctx: MutationCtx,
  seatId: Id<"seatReservations">
) {
  await releaseSeatCore(ctx, seatId);
  return await ctx.db.get(seatId);
}

/** Releases a seat reservation and ends its associated workspaces by setting endedAt. */
export const releaseSeat = internalMutation({
  args: { id: v.id("seatReservations") },
  handler: async (ctx, args) => {
    return await releaseSeatImpl(ctx, args.id);
  },
});

/**
 * Releases the seat attached to a session pack, if one exists. Called when a
 * pack is fully refunded (admin route or provider webhook) so the refunded
 * student does not keep occupying an instructor's capacity until natural
 * expiry.
 *
 * Idempotent: a pack with no seat, or an already-released seat, returns
 * `released: false` rather than throwing — refund retries must not fail on
 * the second pass.
 */
export const releaseSeatBySessionPackId = internalMutation({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();

    if (!seat) {
      return { released: false, reason: "no_seat" as const };
    }
    if (seat.status === "released") {
      return { released: false, reason: "already_released" as const };
    }

    const result = await releaseSeatCore(ctx, seat._id, {
      endWorkspaces: true,
      reason: "refund",
    });
    return {
      released: result.released,
      seatId: seat._id,
      inventoryRestored: result.inventoryRestored,
    };
  },
});

/** Extends a seat reservation's expiration date by a number of days and reactivates it. */
export const extendSeat = internalMutation({
  args: { 
    id: v.id("seatReservations"), 
    days: v.number() 
  },
  handler: async (ctx, args) => {
    const seat = await ctx.db.get(args.id);
    if (!seat) {
      throw new Error("Seat reservation not found");
    }
    
    const newExpiration = seat.seatExpiresAt + (args.days * 24 * 60 * 60 * 1000);
    await ctx.db.patch(args.id, { 
      seatExpiresAt: newExpiration,
      status: "active",
    });
    
    return await ctx.db.get(args.id);
  },
});

/** Permanently deletes a seat reservation by ID. */
export const deleteSeatReservation = internalMutation({
  args: { id: v.id("seatReservations") },
  handler: async (ctx, args) => {
    await ctx.db.delete(args.id);
  },
});

/** Transitions expired active seats to grace period, and releases seats whose grace period has ended, ending associated workspaces. */
export const processExpiredSeats = internalMutation({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const now = Date.now();
    const expiredSeats = await ctx.db
      .query("seatReservations")
      .withIndex("by_instructorId_status", (q) =>
        q.eq("instructorId", args.instructorId).eq("status", "active")
      )
      .filter((q) => q.lt(q.field("seatExpiresAt"), now))
      .collect();

    for (const seat of expiredSeats) {
      if (seat.gracePeriodEndsAt && now >= seat.gracePeriodEndsAt) {
        await ctx.db.patch(seat._id, { status: "released" });
        const workspaces = await ctx.db
          .query("workspaces")
          .withIndex("by_seatReservationId", (q) => q.eq("seatReservationId", seat._id))
          .collect();
        for (const ws of workspaces) {
          await ctx.db.patch(ws._id, { endedAt: now });
        }
      } else if (!seat.gracePeriodEndsAt) {
        const gracePeriodEnd = now + (7 * 24 * 60 * 60 * 1000);
        await ctx.db.patch(seat._id, {
          status: "grace",
          gracePeriodEndsAt: gracePeriodEnd,
        });
      }
    }

    const expiredGraceSeats = await ctx.db
      .query("seatReservations")
      .withIndex("by_instructorId_status", (q) =>
        q.eq("instructorId", args.instructorId).eq("status", "grace")
      )
      .filter((q) => q.lt(q.field("gracePeriodEndsAt"), now))
      .collect();

    for (const seat of expiredGraceSeats) {
      await ctx.db.patch(seat._id, { status: "released" });
      const workspaces = await ctx.db
        .query("workspaces")
        .withIndex("by_seatReservationId", (q) => q.eq("seatReservationId", seat._id))
        .collect();
      for (const ws of workspaces) {
        await ctx.db.patch(ws._id, { endedAt: now });
      }
    }

    return expiredSeats;
  },
});

export const migrateSeatReservation = internalMutation({
  args: {
    id: v.string(),
    instructorId: v.id("instructors"),
    userId: v.string(),
    sessionPackId: v.id("sessionPacks"),
    seatExpiresAt: v.number(),
    gracePeriodEndsAt: v.optional(v.number()),
    finalWarningNotificationSentAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("active"), v.literal("grace"), v.literal("released"))),
  },
  handler: async (ctx, args) => {
    const existingByPack = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();

    if (existingByPack) {
      const updates: Record<string, unknown> = {};
      if (args.status) updates.status = args.status;
      if (args.seatExpiresAt) updates.seatExpiresAt = args.seatExpiresAt;
      if (args.gracePeriodEndsAt) updates.gracePeriodEndsAt = args.gracePeriodEndsAt;
      if (args.finalWarningNotificationSentAt) updates.finalWarningNotificationSentAt = args.finalWarningNotificationSentAt;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existingByPack._id, updates);
      }
      return { action: "updated", id: existingByPack._id };
    }

    const insertResult = await ctx.db.insert("seatReservations", {
      instructorId: args.instructorId,
      userId: args.userId,
      sessionPackId: args.sessionPackId,
      seatExpiresAt: args.seatExpiresAt,
      gracePeriodEndsAt: args.gracePeriodEndsAt ?? undefined,
      finalWarningNotificationSentAt: args.finalWarningNotificationSentAt ?? undefined,
      status: args.status ?? "active",
    });

    return { action: "inserted", id: insertResult };
  },
});

export const updateFinalWarningSent = internalMutation({
  args: {
    seatId: v.id("seatReservations"),
    sentAt: v.number(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.seatId, {
      finalWarningNotificationSentAt: args.sentAt,
    });
    return { success: true };
  },
});

export const getSeatBySessionPackId = internalQuery({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();
  },
});

export const releaseSeatById = internalMutation({
  args: { seatId: v.id("seatReservations") },
  handler: async (ctx, args) => {
    // The hourly sweep historically did not end workspaces; keep that and
    // only add the inventory return.
    const result = await releaseSeatCore(ctx, args.seatId, {
      endWorkspaces: false,
      reason: "expired",
    });
    return { success: true, ...result };
  },
});

export const listSeatsNeedingWarning = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const warningThreshold = now + 12 * 60 * 60 * 1000;

    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_status", (q) => q.eq("status", "grace"))
      .filter((q) =>
        q.and(
          q.lte(q.field("gracePeriodEndsAt"), warningThreshold),
          q.gt(q.field("gracePeriodEndsAt"), now),
          q.eq(q.field("finalWarningNotificationSentAt"), undefined)
        )
      )
      .collect();

    return seats.map((seat) => ({
      seatId: seat._id,
      sessionPackId: seat.sessionPackId,
      gracePeriodEndsAt: seat.gracePeriodEndsAt,
      userId: seat.userId,
    }));
  },
});

export const sendGracePeriodFinalWarning = internalAction({
  args: {},
  handler: async (ctx) => {
    const seats = await ctx.runQuery(internal.seatReservations.listSeatsNeedingWarning, {});

    let sentCount = 0;
    let failedCount = 0;
    for (const seat of seats) {
      try {
        const result = await ctx.runAction(internal.notifications.handleNotificationSend, {
          payload: {
            type: "grace_period_final_warning",
            userId: seat.userId,
            sessionPackId: seat.sessionPackId,
            message: "Your seat will be released in 12 hours. Renew now to keep your mentorship active.",
            gracePeriodEndsAt: seat.gracePeriodEndsAt ?? undefined,
          },
        });

        if (result.success) {
          try {
            await ctx.runMutation(internal.seatReservations.updateFinalWarningSent, {
              seatId: seat.seatId,
              sentAt: Date.now(),
            });
            sentCount++;
          } catch (mutationErr) {
            console.error(`Failed to mark warning sent for seat ${seat.seatId}:`, mutationErr);
            failedCount++;
          }
        } else {
          console.warn(`Notification send returned success=false for seat ${seat.seatId}:`, result);
          failedCount++;
        }
      } catch (actionErr) {
        console.error(`Failed to send notification for seat ${seat.seatId}:`, actionErr);
        failedCount++;
      }
    }

    return { success: true, warningsSent: sentCount, failedCount };
  },
});

export const linkSeatReservationsByEmail = internalMutation({
  args: {
    clerkUserId: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const normalizedEmail = args.email.toLowerCase().trim();
    const placeholderUserId = `email:${normalizedEmail}`;

    const seatsToLink = await ctx.db
      .query("seatReservations")
      .withIndex("by_userId", (q) => q.eq("userId", placeholderUserId))
      .collect();

    for (const seat of seatsToLink) {
      await ctx.db.patch(seat._id, { userId: args.clerkUserId });
    }

    return { linked: seatsToLink.length };
  },
});

