import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { resolveActiveWorkspaceForPair } from "./workspaces";
import { releaseSeatCore } from "./lib/seatLifecycle";
import { restoreInventoryForPack } from "./lib/inventory";
import { packProductFields } from "./lib/sessionPackProduct";
import { migrateNotificationsForUser } from "./notificationsCenter";
import { writeAuditLog } from "./auditLog";
import { isAdminUser } from "./admin";

/** Returns a session pack by its ID, or null if not authenticated. */
export const getSessionPackById = query({
  args: { id: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Returns all session packs belonging to a given user. */
export const getUserSessionPacks = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
  },
});

/** Returns active, non-expired session packs for the authenticated user, including the linked workspace ID. */
export const getUserActiveSessionPacks = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user || user.subject !== args.userId) {
      return [];
    }
    // Sessions never expire (D-2): the date is an access review, not a
    // deadline, so a pack past it with sessions left stays bookable.
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId_status_expiresAt", (q) =>
        q.eq("userId", args.userId).eq("status", "active")
      )
      .filter((q) => q.gt(q.field("remainingSessions"), 0))
      .collect();

    const uniqueInstructorIds = [...new Set(packs.map((pack) => pack.instructorId))];
    const workspaceByInstructorId = new Map<Id<"instructors">, Doc<"workspaces"> | null>();
    await Promise.all(
      uniqueInstructorIds.map(async (instructorId) => {
        const workspace = await resolveActiveWorkspaceForPair(ctx, {
          instructorId,
          studentUserId: args.userId,
        });
        workspaceByInstructorId.set(instructorId, workspace);
      })
    );

    return packs.map((pack) => ({
      ...pack,
      workspaceId: workspaceByInstructorId.get(pack.instructorId)?._id ?? null,
    }));
  },
});

/** Returns active session packs for a user with instructor information included. Used by student dashboard. */
export const getUserSessionPacksWithInstructors = query({
  args: {
    userId: v.string(),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const limit = args.limit ?? 100;
    const offset = args.offset ?? 0;

    // Same D-2 rule as getUserActiveSessionPacks: no date filter.
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId_status_expiresAt", (q) =>
        q.eq("userId", args.userId).eq("status", "active")
      )
      .filter((q) => q.gt(q.field("remainingSessions"), 0))
      .collect();

    const sortedPacks = packs.sort((a, b) => b._creationTime - a._creationTime);
    const paginatedPacks = sortedPacks.slice(offset, offset + limit);

    const packsWithInstructors = await Promise.all(
      paginatedPacks.map(async (pack) => {
        const instructor = await ctx.db.get(pack.instructorId);
        let instructorUser = null;
        if (instructor?.userId) {
          const userId = instructor.userId;
          const users = await ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();
          instructorUser = users;
        }

        return {
          id: pack._id,
          userId: pack.userId,
          instructorId: pack.instructorId,
          totalSessions: pack.totalSessions,
          remainingSessions: pack.remainingSessions,
          status: pack.status,
          purchasedAt: pack.purchasedAt,
          expiresAt: pack.expiresAt,
          paymentId: pack.paymentId,
          instructor: instructor ? {
            id: instructor._id,
            userId: instructor.userId,
            name: instructor.name,
            bio: instructor.bio,
            tagline: instructor.tagline,
            profileImageUrl: instructor.profileImageStorageId
              ? (await ctx.storage.getUrl(instructor.profileImageStorageId as Id<"_storage">)) ?? instructor.profileImageUrl
              : instructor.profileImageUrl,
          } : null,
          instructorUser: instructorUser ? {
            email: instructorUser.email,
          } : null,
        };
      })
    );

    return {
      items: packsWithInstructors,
      total: packs.length,
      limit,
      offset,
    };
  },
});

/** Returns the total remaining sessions for a user across all active packs. Used by student dashboard stats. */
export const getUserTotalRemainingSessions = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    // Sessions never expire (D-2): the date is an access review, not a
    // deadline, so a pack past it with sessions left stays bookable.
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId_status_expiresAt", (q) =>
        q.eq("userId", args.userId).eq("status", "active")
      )
      .filter((q) => q.gt(q.field("remainingSessions"), 0))
      .collect();

    const total = packs.reduce((sum, pack) => sum + (pack.remainingSessions || 0), 0);
    return total;
  },
});

/** Returns all session packs associated with a given instructor. */
export const getInstructorSessionPacks = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("sessionPacks")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns the session pack linked to a specific payment. */
export const getSessionPackByPaymentId = query({
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("sessionPacks")
      .withIndex("by_paymentId", (q) => q.eq("paymentId", args.paymentId))
      .first();
  },
});

/**
 * Identity-free lookup for the `CONVEX_HTTP_KEY`-gated
 * `/session-packs/get-by-payment-id` endpoint (platform refund workers).
 */
export const getSessionPackByPaymentIdInternal = internalQuery({
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("sessionPacks")
      .withIndex("by_paymentId", (q) => q.eq("paymentId", args.paymentId))
      .first();
  },
});

/** Returns true if the user has any other session pack with the same instructor (optionally excluding a given pack). */
export const hasPriorPackWithInstructor = query({
  args: {
    userId: v.string(),
    instructorId: v.id("instructors"),
    excludeSessionPackId: v.optional(v.id("sessionPacks")),
  },
  handler: async (ctx, args) => {
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .filter((q) =>
        q.and(
          q.eq(q.field("instructorId"), args.instructorId),
          args.excludeSessionPackId
            ? q.neq(q.field("_id" as any), args.excludeSessionPackId)
            : q.eq(q.field("instructorId"), args.instructorId)
        )
      )
      .collect();

    return packs.length > 0;
  },
});

const createSessionPackArgs = {
  userId: v.string(),
  instructorId: v.id("instructors"),
  totalSessions: v.optional(v.number()),
  remainingSessions: v.optional(v.number()),
  expiresAt: v.optional(v.number()),
  paymentId: v.optional(v.id("payments")),
  productId: v.optional(v.id("products")),
  mentorshipType: v.optional(v.union(v.literal("oneOnOne"), v.literal("group"))),
};

/**
 * Creates a session pack idempotently. A retried Inngest purchase step
 * passes the same `paymentId`, so return the existing pack instead of
 * creating a duplicate entitlement.
 */
export const createSessionPackInternal = internalMutation({
  args: createSessionPackArgs,
  handler: async (ctx, args) => {
    if (args.paymentId !== undefined) {
      // Fulfilment is a chain of separate mutations. A refund can land after
      // the order is marked paid but before this pack exists (e.g. the worker
      // pauses between steps), and the refund close-out then finds nothing to
      // close. Re-check the money state INSIDE this mutation: Convex runs it
      // transactionally, so a refund that committed first is visible here and
      // a refund that commits after finds this pack and closes it. Without
      // this, a refunded order ended up with an active pack.
      const payment = await ctx.db.get(args.paymentId);
      if (!payment) throw new Error("Payment not found");
      if (payment.status === "refunded") {
        throw new Error(
          "Payment is refunded; refusing to create a session pack",
        );
      }
      const order = await ctx.db.get(payment.orderId);
      if (!order) throw new Error("Order not found");
      if (order.status === "refunded" || order.status === "canceled") {
        throw new Error(
          `Order is ${order.status}; refusing to create a session pack`,
        );
      }

      const existing = await ctx.db
        .query("sessionPacks")
        .withIndex("by_paymentId", (q) => q.eq("paymentId", args.paymentId))
        .first();
      if (existing) {
        return existing;
      }
    }

    const totalSessions = args.totalSessions ?? 4;
    const id = await ctx.db.insert("sessionPacks", {
      userId: args.userId,
      instructorId: args.instructorId,
      totalSessions,
      remainingSessions: args.remainingSessions ?? totalSessions,
      purchasedAt: Date.now(),
      expiresAt: args.expiresAt,
      status: "active",
      paymentId: args.paymentId ?? undefined,
      productId: args.productId,
      mentorshipType: args.mentorshipType,
    });
    return await ctx.db.get(id);
  },
});

/** Creates a new session pack for admin-added students without payment. */
export const createAdminSessionPack = mutation({
  args: {
    userId: v.string(),
    instructorId: v.id("instructors"),
    totalSessions: v.number(),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();

    if (!user || user.role !== "admin") {
      throw new Error("Forbidden: Admin role required");
    }

    if (args.totalSessions < 1) {
      throw new Error("totalSessions must be at least 1");
    }

    const id = await ctx.db.insert("sessionPacks", {
      userId: args.userId,
      instructorId: args.instructorId,
      totalSessions: args.totalSessions,
      remainingSessions: args.totalSessions,
      purchasedAt: Date.now(),
      expiresAt: args.expiresAt,
      status: "active",
      paymentId: undefined,
    });
    return await ctx.db.get(id);
  },
});

/** Updates remaining sessions, expiration, or status of a session pack. */
export const updateSessionPack = internalMutation({
  args: {
    id: v.id("sessionPacks"),
    remainingSessions: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("active"), v.literal("depleted"), v.literal("expired"), v.literal("refunded"))),
  },
  handler: async (ctx, args) => {
    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/** Decrements remaining sessions and marks the pack as depleted when zero. */
export const useSession = internalMutation({
  args: { id: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const pack = await ctx.db.get(args.id);
    if (!pack || pack.deletedAt) {
      throw new Error("Session pack not found");
    }
    
    if (pack.remainingSessions <= 0) {
      throw new Error("No sessions remaining");
    }
    
    const newRemaining = pack.remainingSessions - 1;
    const newStatus = newRemaining <= 0
      ? pack.status === "active" || pack.status === "depleted" ? "depleted" : pack.status
      : pack.status;
    
    await ctx.db.patch(args.id, {
      remainingSessions: newRemaining,
      status: newStatus,
    });
    
    return await ctx.db.get(args.id);
  },
});

/** Marks a session pack as refunded. */
export const refundSessionPackInternal = internalMutation({
  args: { id: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { status: "refunded" });
    return await ctx.db.get(args.id);
  },
});

/** Soft-deletes a session pack by setting its deletedAt timestamp. */
export const deleteSessionPack = internalMutation({
  args: { id: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

/**
 * Verify the caller is allowed to mutate a session pack. Either a
 * platform admin (via users.role) or the instructor that owns the
 * pack. Throws on auth failure. Defense-in-depth: the REST routes
 * already verify ownership before calling these mutations, but the
 * Convex HTTP client exposes public mutations to any caller, so
 * every mutation that touches packs must enforce this check itself.
 */
async function assertCanModifySessionPack(
  ctx: QueryCtx,
  packId: Id<"sessionPacks">,
  userSubject: string
): Promise<Doc<"sessionPacks">> {
  const pack = await ctx.db.get(packId);
  if (!pack || pack.deletedAt) {
    throw new Error("Session pack not found");
  }

  const admin = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", userSubject))
    .first();
  if (admin?.role === "admin") {
    return pack;
  }

  const instructor = await ctx.db
    .query("instructors")
    .withIndex("by_userId", (q) => q.eq("userId", userSubject))
    .first();
  if (!instructor || pack.instructorId !== instructor._id) {
    throw new Error("Not authorized for this session pack");
  }

  return pack;
}

/** Adds sessions to a session pack. Requires auth — admin or the owning instructor. */
export const addSessionsToPack = mutation({
  args: {
    id: v.id("sessionPacks"),
    amount: v.number(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const pack = await assertCanModifySessionPack(ctx, args.id, user.subject);

    const newRemaining = pack.remainingSessions + args.amount;
    // Growing the pack changes `totalSessions`, which refund lookups used to
    // match against `products.sessionsPerPack`. Capture the purchased
    // product/inventory type first so a later refund restores the correct
    // pool. (No-op when the pack already records it.)
    const productFields =
      args.amount > 0 ? await packProductFields(ctx, pack) : {};
    await ctx.db.patch(args.id, {
      totalSessions: pack.totalSessions + args.amount,
      remainingSessions: newRemaining,
      status: pack.status === "depleted" && newRemaining > 0 ? "active" : pack.status,
      ...productFields,
    });

    return await ctx.db.get(args.id);
  },
});

/** Removes sessions from a session pack. Requires auth — admin or the owning instructor. */
export const removeSessionsFromPack = mutation({
  args: {
    id: v.id("sessionPacks"),
    amount: v.number(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const pack = await assertCanModifySessionPack(ctx, args.id, user.subject);

    const newRemaining = pack.remainingSessions - args.amount;
    if (newRemaining < 0) {
      throw new Error("Cannot remove more sessions than remaining");
    }

    const status = newRemaining === 0
      ? pack.status === "active" || pack.status === "depleted" ? "depleted" : pack.status
      : pack.status;
    await ctx.db.patch(args.id, {
      remainingSessions: newRemaining,
      status,
    });

    return await ctx.db.get(args.id);
  },
});

/** Atomically sets the remaining sessions for a session pack. Requires auth — admin or the owning instructor. */
export const setRemainingSessions = mutation({
  args: {
    id: v.id("sessionPacks"),
    amount: v.number(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const pack = await assertCanModifySessionPack(ctx, args.id, user.subject);

    const newRemaining = Math.max(0, Math.min(args.amount, pack.totalSessions));
    const status = newRemaining === 0
      ? pack.status === "active" || pack.status === "depleted" ? "depleted" : pack.status
      : pack.status === "depleted" ? "active" : pack.status;
    await ctx.db.patch(args.id, {
      remainingSessions: newRemaining,
      status,
    });

    return await ctx.db.get(args.id);
  },
});

/** Restores the total and remaining session counts for a session pack. Requires auth — admin or the owning instructor. */
export const restoreSessionCounts = mutation({
  args: {
    id: v.id("sessionPacks"),
    totalSessions: v.number(),
    remainingSessions: v.number(),
    expectedTotalSessions: v.number(),
    expectedRemainingSessions: v.number(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const pack = await assertCanModifySessionPack(ctx, args.id, user.subject);

    if (
      pack.totalSessions !== args.expectedTotalSessions ||
      pack.remainingSessions !== args.expectedRemainingSessions
    ) {
      throw new ConvexError({
        code: "SESSION_PACK_UNDO_CONFLICT",
        message: "Session pack changed before undo could be applied",
      });
    }

    const totalSessions = Math.max(0, args.totalSessions);
    const remainingSessions = Math.max(0, Math.min(args.remainingSessions, totalSessions));
    const status = remainingSessions === 0
      ? pack.status === "active" || pack.status === "depleted" ? "depleted" : pack.status
      : pack.status === "depleted" ? "active" : pack.status;
    await ctx.db.patch(args.id, {
      totalSessions,
      remainingSessions,
      status,
    });

    return await ctx.db.get(args.id);
  },
});

/**
 * Atomically sets BOTH the total and remaining session counts for a
 * session pack. Used by the instructor "Edit session count" dialog
 * (apps/platform/components/workspace/session-count-controls.tsx)
 * when an instructor types the exact values they want, replacing the
 * +/- quick-adjust buttons.
 *
 * Mirrors the optimistic-concurrency pattern from
 * `restoreSessionCounts`: refuses to apply if the `expected*` fields
 * don't match the current server values, surfacing
 * `SESSION_PACK_UNDO_CONFLICT` so the UI can prompt the user to
 * reload before retrying.
 *
 * Validation:
 *   - both fields must be non-negative integers
 *   - `remainingSessions <= totalSessions`
 *   - if either validation fails, throws ConvexError with a code the
 *     API route can translate into a 400.
 *
 * Authorization matches `restoreSessionCounts` and `setRemainingSessions`:
 * admin or the pack's owning instructor (via `assertCanModifySessionPack`).
 */
export const setSessionPackTotals = mutation({
  args: {
    id: v.id("sessionPacks"),
    totalSessions: v.number(),
    remainingSessions: v.number(),
    expectedTotalSessions: v.number(),
    expectedRemainingSessions: v.number(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      throw new Error("Unauthorized");
    }
    const pack = await assertCanModifySessionPack(ctx, args.id, user.subject);

    if (
      pack.totalSessions !== args.expectedTotalSessions ||
      pack.remainingSessions !== args.expectedRemainingSessions
    ) {
      throw new ConvexError({
        code: "SESSION_PACK_UNDO_CONFLICT",
        message: "Session pack changed before edit could be applied",
      });
    }

    if (!Number.isInteger(args.totalSessions) || !Number.isInteger(args.remainingSessions)) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Total and remaining must be integers",
      });
    }
    if (args.totalSessions < 0 || args.remainingSessions < 0) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Total and remaining must be non-negative",
      });
    }
    if (args.remainingSessions > args.totalSessions) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Remaining cannot exceed total",
      });
    }

    const totalSessions = args.totalSessions;
    const remainingSessions = args.remainingSessions;
    const status = remainingSessions === 0
      ? pack.status === "active" || pack.status === "depleted" ? "depleted" : pack.status
      : pack.status === "depleted" ? "active" : pack.status;
    await ctx.db.patch(args.id, {
      totalSessions,
      remainingSessions,
      status,
    });

    return await ctx.db.get(args.id);
  },
});

/**
 * HUC-194: admin-only edit of a pack's session counts and access-review date.
 *
 * This is deliberately narrower than `setSessionPackTotals`: it requires an
 * admin (not the owning instructor), a reason, and optimistic concurrency,
 * and it writes an audit row. Access review is a date only — changing it must
 * never forfeit sessions, so status is recomputed but sessions are untouched.
 */
export const adminUpdatePackDetails = mutation({
  args: {
    id: v.id("sessionPacks"),
    totalSessions: v.number(),
    remainingSessions: v.number(),
    expiresAt: v.union(v.number(), v.null()),
    expectedTotalSessions: v.number(),
    expectedRemainingSessions: v.number(),
    expectedExpiresAt: v.union(v.number(), v.null()),
    reason: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    // Reuse the canonical admin gate: it checks both `users.userId` and
    // `users.clerkId`, so a linked row whose Clerk subject differs from its
    // internal userId still authorizes correctly.
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }

    const pack = await ctx.db.get(args.id);
    if (!pack || pack.deletedAt) {
      throw new Error("Session pack not found");
    }
    if (pack.status === "refunded") {
      throw new ConvexError({
        code: "SESSION_PACK_REFUNDED",
        message: "Refunded packs cannot be edited",
      });
    }

    const reason = args.reason.trim();
    if (reason.length < 3) {
      throw new ConvexError({
        code: "SESSION_PACK_REASON_REQUIRED",
        message: "A reason of at least 3 characters is required",
      });
    }
    if (reason.length > 500) {
      throw new ConvexError({
        code: "SESSION_PACK_REASON_TOO_LONG",
        message: "Reason must be 500 characters or fewer",
      });
    }

    if (
      pack.totalSessions !== args.expectedTotalSessions ||
      pack.remainingSessions !== args.expectedRemainingSessions ||
      (pack.expiresAt ?? null) !== args.expectedExpiresAt
    ) {
      throw new ConvexError({
        code: "SESSION_PACK_EDIT_CONFLICT",
        message: "Session pack changed before the edit could be applied",
      });
    }

    if (
      !Number.isInteger(args.totalSessions) ||
      !Number.isInteger(args.remainingSessions)
    ) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Total and remaining must be integers",
      });
    }
    if (args.totalSessions < 0 || args.remainingSessions < 0) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Total and remaining must be non-negative",
      });
    }
    if (args.remainingSessions > args.totalSessions) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Remaining cannot exceed total",
      });
    }
    if (args.expiresAt !== null && !Number.isFinite(args.expiresAt)) {
      throw new ConvexError({
        code: "SESSION_PACK_INVALID_VALUE",
        message: "Access review date must be a valid date",
      });
    }

    const countsChanged =
      args.totalSessions !== pack.totalSessions ||
      args.remainingSessions !== pack.remainingSessions;

    // A date-only edit must never silently reactivate an expired/depleted
    // pack. Count edits may reactivate because the admin explicitly changed
    // the entitlement; a date edit is informational.
    const status = !countsChanged
      ? pack.status
      : args.remainingSessions === 0
        ? pack.status === "active" || pack.status === "depleted"
          ? "depleted"
          : pack.status
        : pack.status === "depleted" || pack.status === "expired"
          ? "active"
          : pack.status;

    // Reactivating a pack whose seat was already released would report
    // success while the student has no workspace and the released
    // capacity is still available for sale. Reject it instead; a new
    // pack (or an explicit seat re-reservation) is the safe path.
    if (status === "active" && pack.status !== "active") {
      const seat = await ctx.db
        .query("seatReservations")
        .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
        .first();
      if (seat?.status === "released") {
        throw new ConvexError({
          code: "SESSION_PACK_SEAT_RELEASED",
          message:
            "This pack's seat was released when it expired. Create a new pack or re-reserve a seat instead of adding sessions here.",
        });
      }
    }

    // Persist purchase provenance before the size changes. The size
    // fallback in `packProductFields` matches on the pack's current
    // `totalSessions`, so it must run before the new value is written;
    // otherwise a legacy pack can lose its product/mentorship-type match
    // and a later refund restores the wrong inventory.
    const productFields =
      args.totalSessions !== pack.totalSessions
        ? await packProductFields(ctx, pack)
        : {};

    await ctx.db.patch(args.id, {
      totalSessions: args.totalSessions,
      remainingSessions: args.remainingSessions,
      expiresAt: args.expiresAt === null ? undefined : args.expiresAt,
      status,
      ...productFields,
    });

    await writeAuditLog(ctx, {
      actorId: identity.subject,
      actorRole: "admin",
      action: "admin_update_session_pack",
      targetType: "sessionPack",
      targetId: args.id,
      details: `Updated pack: ${pack.totalSessions}→${args.totalSessions} total, ${pack.remainingSessions}→${args.remainingSessions} remaining, access review ${pack.expiresAt ?? "none"}→${args.expiresAt ?? "none"}`,
      metadata: {
        reason,
        before: {
          totalSessions: pack.totalSessions,
          remainingSessions: pack.remainingSessions,
          expiresAt: pack.expiresAt ?? null,
          status: pack.status,
        },
        after: {
          totalSessions: args.totalSessions,
          remainingSessions: args.remainingSessions,
          expiresAt: args.expiresAt,
          status,
        },
      },
    });

    return await ctx.db.get(args.id);
  },
});

export const migrateSessionPack = internalMutation({
  args: {
    id: v.string(),
    userId: v.string(),
    instructorId: v.id("instructors"),
    totalSessions: v.optional(v.number()),
    remainingSessions: v.optional(v.number()),
    purchasedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("active"), v.literal("depleted"), v.literal("expired"), v.literal("refunded"))),
    paymentId: v.optional(v.id("payments")),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    let existing = null;

    if (args.paymentId) {
      existing = await ctx.db
        .query("sessionPacks")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .filter((q) => q.eq(q.field("paymentId"), args.paymentId))
        .first();
    }

    if (!existing && args.id) {
      const allPacksForUser = await ctx.db
        .query("sessionPacks")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .collect();
      existing = allPacksForUser.find(p => p.legacyId === args.id);
    }

    if (existing) {
      const updates: Record<string, unknown> = {};
      if (args.totalSessions) updates.totalSessions = args.totalSessions;
      if (args.remainingSessions) updates.remainingSessions = args.remainingSessions;
      if (args.status) updates.status = args.status;
      if (args.expiresAt) updates.expiresAt = args.expiresAt;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existing._id, updates);
      }
      return { action: "updated", id: existing._id };
    }

    const insertResult = await ctx.db.insert("sessionPacks", {
      userId: args.userId,
      instructorId: args.instructorId,
      totalSessions: args.totalSessions ?? 4,
      remainingSessions: args.remainingSessions ?? 4,
      purchasedAt: args.purchasedAt ?? Date.now(),
      expiresAt: args.expiresAt ?? undefined,
      status: args.status ?? "active",
      paymentId: args.paymentId ?? undefined,
      legacyId: args.id,
    });

    return { action: "inserted", id: insertResult };
  },
});

export const linkSessionPacksByEmail = internalMutation({
  args: {
    clerkUserId: v.string(),
    email: v.string(),
  },
  handler: async (ctx, args) => {
    const normalizedEmail = args.email.toLowerCase().trim();
    const placeholderUserId = `email:${normalizedEmail}`;

    const packsToLink = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", placeholderUserId))
      .collect();

    for (const pack of packsToLink) {
      await ctx.db.patch(pack._id, { userId: args.clerkUserId });
    }
    const notificationsMoved = await migrateNotificationsForUser(
      ctx,
      placeholderUserId,
      args.clerkUserId
    );

    return { linked: packsToLink.length, notificationsMoved };
  },
});

/**
 * Merges unused sessions from a student's prior pack(s) with the same
 * instructor into a newly purchased pack (D6 rollover).
 *
 * Runs after fulfilment has created the new pack, seat, and workspace. Prior
 * seats are marked `released` (not via `releaseSeat`, which would end the
 * shared workspace) so the student does not occupy two seats for the same
 * mentorship. The prior pack keeps its row for history and records
 * `rolledIntoPackId`, which is also the idempotency key.
 *
 * Only `active` packs with sessions remaining are merged. Refunded packs are
 * excluded on purpose: a refund cannot resurrect sessions that were paid back.
 */
export const rolloverPriorPacks = internalMutation({
  args: {
    userId: v.string(),
    instructorId: v.id("instructors"),
    newSessionPackId: v.id("sessionPacks"),
  },
  handler: async (ctx, args) => {
    const newPack = await ctx.db.get(args.newSessionPackId);
    if (!newPack) {
      throw new Error("Session pack not found");
    }

    const siblings = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId_instructorId_status", (q) =>
        q.eq("userId", args.userId).eq("instructorId", args.instructorId)
      )
      .collect();

    // Only merge OLDER packs into this one, and only while the destination is
    // still active. Two concurrent purchases for the same pair would otherwise
    // expire each other (A merges B, then B merges A), leaving both closed.
    if (newPack.status !== "active" || newPack.deletedAt !== undefined) {
      return { carriedSessions: 0, totalSessions: newPack.totalSessions };
    }

    const mergeable = siblings.filter(
      (pack) =>
        pack._id !== args.newSessionPackId &&
        pack.status === "active" &&
        pack.remainingSessions > 0 &&
        pack.rolledIntoPackId === undefined &&
        pack.deletedAt === undefined &&
        // Strict total order, not just `purchasedAt <=`: two purchases in the
        // same millisecond would otherwise each absorb the other.
        (pack.purchasedAt < newPack.purchasedAt ||
          (pack.purchasedAt === newPack.purchasedAt && pack._id < newPack._id))
    );

    if (mergeable.length === 0) {
      return { carriedSessions: 0, totalSessions: newPack.totalSessions };
    }

    let carriedSessions = 0;

    // Move already-booked sessions to the new pack. Leaving them on the old
    // pack let a student attend a booked session while keeping its credit in
    // the new pack (the old pack decremented 0 → 0).
    for (const pack of mergeable) {
      carriedSessions += pack.remainingSessions;

      const booked = await ctx.db
        .query("sessions")
        .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
        .collect();
      for (const session of booked) {
        if (session.status === "scheduled") {
          await ctx.db.patch(session._id, { sessionPackId: args.newSessionPackId });
        }
      }

      await ctx.db.patch(pack._id, {
        status: "expired",
        remainingSessions: 0,
        rolledIntoPackId: args.newSessionPackId,
        carriedSessions: pack.remainingSessions,
      });

      const seat = await ctx.db
        .query("seatReservations")
        .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
        .first();

      if (seat && seat.status !== "released") {
        // Status only: the workspace is shared with the new seat, so ending it
        // would close the thread the student is meant to keep using. The
        // inventory unit is returned exactly once by the core.
        await releaseSeatCore(ctx, seat._id, {
          endWorkspaces: false,
          reason: "rollover",
          // The student is continuing on the new pack; do not tell them
          // their seat ended.
          notify: false,
        });
      }
    }

    const totalSessions = newPack.totalSessions + carriedSessions;
    const remainingSessions = newPack.remainingSessions + carriedSessions;

    await ctx.db.patch(newPack._id, {
      totalSessions,
      remainingSessions,
      carriedSessions: (newPack.carriedSessions ?? 0) + carriedSessions,
      carriedFromPackId: newPack.carriedFromPackId ?? mergeable[0]?._id,
    });

    return { carriedSessions, totalSessions };
  },
});

async function releasePackSeat(
  ctx: MutationCtx,
  sessionPackId: Id<"sessionPacks">,
  reason = "refund"
) {
  const seat = await ctx.db
    .query("seatReservations")
    .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", sessionPackId))
    .first();
  if (!seat || seat.status === "released") {
    return { released: false, inventoryRestored: false };
  }
  return await releaseSeatCore(ctx, seat._id, {
    endWorkspaces: true,
    reason,
  });
}

/**
 * Single refund close-out used by both the admin route and the provider
 * webhook, so one refund cannot add two seats or leave two different end
 * states.
 *
 * Credit provenance:
 * - A pack that was rolled into a newer one (refunding the OLD payment) removes
 *   its carried credits from the destination, leaving the newer purchase's
 *   credits intact.
 * - A pack that carries credits (refunding the NEW payment) gives back only the
 *   sessions that payment funded; carried credits stay usable.
 * - An ordinary pack closes fully.
 *
 * Idempotent on `status === "refunded"`: the second caller returns without
 * touching inventory or the seat.
 */
export const closeOutRefund = internalMutation({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const pack = await ctx.db.get(args.sessionPackId);
    if (!pack) throw new Error("Session pack not found");

    if (pack.refundClosedAt !== undefined || pack.status === "refunded") {
      return { alreadyClosed: true, closed: true, seatReleased: false, inventoryRestored: false };
    }

    const closedAt = Date.now();

    // Refunding the payment that funded an older, rolled-over pack.
    if (pack.rolledIntoPackId) {
      const destination = await ctx.db.get(pack.rolledIntoPackId);
      const carried = pack.carriedSessions ?? 0;

      if (destination && carried > 0) {
        const remaining = Math.max(0, destination.remainingSessions - carried);
        const total = Math.max(remaining, destination.totalSessions - carried);

        if (remaining === 0) {
          await ctx.db.patch(destination._id, { remainingSessions: 0, totalSessions: total, status: "depleted" });
          const seat = await ctx.db
            .query("seatReservations")
            .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", destination._id))
            .first();
          if (seat && seat.status === "active") {
            await ctx.db.patch(seat._id, {
              status: "grace",
              gracePeriodEndsAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
            });
          }
        } else {
          await ctx.db.patch(destination._id, { remainingSessions: remaining, totalSessions: total });
        }
      }

      await ctx.db.patch(pack._id, { status: "refunded", refundClosedAt: closedAt });
      // This pack's seat was released when it rolled over; return its unit
      // directly (the release key makes a repeat a no-op). An expired pack
      // whose seat was already released predates/uses the A6 path: do not
      // retrofit historical units here (the W2 reconciliation report does).
      const rolledSeat = await ctx.db
        .query("seatReservations")
        .withIndex("by_sessionPackId", (q) =>
          q.eq("sessionPackId", pack._id)
        )
        .first();
      const skipExpiredRestore =
        pack.status === "expired" &&
        (!rolledSeat || rolledSeat.status === "released");
      const inventoryRestored = skipExpiredRestore
        ? false
        : await restoreInventoryForPack(ctx, pack, "refund");
      return {
        alreadyClosed: false,
        closed: true,
        seatReleased: false,
        inventoryRestored,
        ...(skipExpiredRestore
          ? { reason: "expired_seat_already_released" }
          : {}),
      };
    }

    // Refunding a pack that carries credits from an earlier purchase.
    const carried = pack.carriedSessions ?? 0;
    if (carried > 0) {
      const purchased = Math.max(0, pack.totalSessions - carried);
      const used = Math.max(0, pack.totalSessions - pack.remainingSessions);
      const carriedUsed = Math.max(0, used - purchased);
      const carriedLeft = Math.max(0, carried - carriedUsed);
      const keepOpen = carriedLeft > 0;

      await ctx.db.patch(pack._id, {
        remainingSessions: carriedLeft,
        totalSessions: Math.max(carriedLeft, carried),
        status: keepOpen ? "active" : "expired",
        refundClosedAt: closedAt,
      });

      if (keepOpen) {
        return {
          alreadyClosed: false,
          closed: false,
          seatReleased: false,
          inventoryRestored: false,
          keptOpen: true,
          carriedLeft,
        };
      }

      const seatBeforeRelease = await ctx.db
        .query("seatReservations")
        .withIndex("by_sessionPackId", (q) =>
          q.eq("sessionPackId", pack._id)
        )
        .first();
      const skipExpiredRestore =
        pack.status === "expired" &&
        (!seatBeforeRelease || seatBeforeRelease.status === "released");
      const seatResult = await releasePackSeat(ctx, pack._id, "refund");
      // Also call the restore directly for a legacy ACTIVE pack whose seat was
      // released by the pre-W2 sweep and never returned its unit. Expired
      // packs are excluded: their unit was either returned by A6 or is handled
      // by the reconciliation report (do not retrofit).
      const inventoryRestored = skipExpiredRestore
        ? false
        : seatResult.inventoryRestored ||
          (await restoreInventoryForPack(ctx, pack, "refund"));
      return {
        alreadyClosed: false,
        closed: true,
        seatReleased: seatResult.released,
        inventoryRestored,
        ...(skipExpiredRestore
          ? { reason: "expired_seat_already_released" }
          : {}),
      };
    }

    // An expired pack whose seat was already released (or never had one) has
    // already returned its inventory unit through the A6 release path — or
    // predates that fix, in which case the W2 reconciliation report handles it
    // with a human sign-off. Refunding must not release again or restore a
    // second unit, and must not retrofit historical expired packs in code.
    const seatBeforeRelease = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) =>
        q.eq("sessionPackId", pack._id)
      )
      .first();

    if (
      pack.status === "expired" &&
      (!seatBeforeRelease || seatBeforeRelease.status === "released")
    ) {
      await ctx.db.patch(pack._id, { status: "refunded", refundClosedAt: closedAt });
      return {
        alreadyClosed: false,
        closed: true,
        seatReleased: false,
        inventoryRestored: false,
        reason: "expired_seat_already_released",
      };
    }

    await ctx.db.patch(pack._id, { status: "refunded", refundClosedAt: closedAt });
    const seatResult = await releasePackSeat(ctx, pack._id, "refund");
    const inventoryRestored =
      seatResult.inventoryRestored ||
      (await restoreInventoryForPack(ctx, pack, "refund"));
    return {
      alreadyClosed: false,
      closed: true,
      seatReleased: seatResult.released,
      inventoryRestored,
    };
  },
});
