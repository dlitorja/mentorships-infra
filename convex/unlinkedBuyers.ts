import { internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { isAdminUser } from "./admin";
import { writeAuditLog } from "./auditLog";

/**
 * W5b: buyers whose entitlement is still attached to the `email:<address>`
 * placeholder identity.
 *
 * Fulfilment creates packs/seats/workspaces under `email:<address>` when the
 * buyer checked out as a guest. The `clerk/user.created` linker moves them to
 * the Clerk id once that address signs up — but only if the buyer signs up and
 * the event fires. Anyone who never signs up stays invisible: they paid, they
 * have sessions, and no account holds them.
 *
 * This module is detection + a **same-address** repair only. It never links a
 * placeholder to a Clerk user with a different address; that is an identity
 * decision, not a cleanup.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_OLDER_THAN_MS = DAY_MS;
const MAX_GROUPS = 500;

export type UnlinkedBuyerGroup = {
  email: string;
  packCount: number;
  seatCount: number;
  workspaceCount: number;
  remainingSessions: number;
  totalSessions: number;
  oldestAt: number;
  sessionPackIds: string[];
  seatReservationIds: string[];
};

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function emailOfPlaceholder(userId: string): string | null {
  if (!userId.startsWith("email:")) return null;
  const email = normalizeEmail(userId.slice("email:".length));
  return email.includes("@") ? email : null;
}

async function requireAdmin(ctx: QueryCtx | MutationCtx): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");
  if (!(await isAdminUser(ctx, identity.subject))) {
    throw new Error("Forbidden: admin role required");
  }
  return identity.subject;
}

type RawGroup = {
  email: string;
  packs: Array<{ id: string; remainingSessions: number; totalSessions: number; at: number }>;
  seats: Array<{ id: string; at: number }>;
};

/**
 * Shared collector for the Admin query and the digest action.
 *
 * Packs are read through `by_status` three times rather than collecting the
 * whole table; refunded rows are excluded because they are already closed.
 * Seats are read through `by_status` too. Workspaces are counted per email with
 * `by_ownerId`, so the largest table is never scanned.
 */
async function collectGroups(
  ctx: QueryCtx,
  olderThanMs: number,
  limit: number
): Promise<{
  groups: UnlinkedBuyerGroup[];
  truncated: boolean;
  cutoff: number;
  matchedEmails: number;
  matchedPacks: number;
  matchedSeats: number;
}> {
  const cutoff = Date.now() - olderThanMs;

  const packStatuses = ["active", "depleted", "expired"] as const;
  const packBatches = await Promise.all(
    packStatuses.map((status) =>
      ctx.db
        .query("sessionPacks")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect()
    )
  );

  const seatBatches = await Promise.all(
    (["active", "grace"] as const).map((status) =>
      ctx.db
        .query("seatReservations")
        .withIndex("by_status", (q) => q.eq("status", status))
        .collect()
    )
  );

  const byEmail = new Map<string, RawGroup>();

  for (const pack of packBatches.flat()) {
    if (pack.deletedAt !== undefined) continue;
    if (pack.purchasedAt > cutoff) continue;
    const email = emailOfPlaceholder(pack.userId);
    if (!email) continue;

    const group = byEmail.get(email) ?? { email, packs: [], seats: [] };
    group.packs.push({
      id: pack._id,
      remainingSessions: pack.remainingSessions,
      totalSessions: pack.totalSessions,
      at: pack.purchasedAt,
    });
    byEmail.set(email, group);
  }

  for (const seat of seatBatches.flat()) {
    if (seat._creationTime > cutoff) continue;
    const email = emailOfPlaceholder(seat.userId);
    if (!email) continue;

    const group = byEmail.get(email) ?? { email, packs: [], seats: [] };
    group.seats.push({ id: seat._id, at: seat._creationTime });
    byEmail.set(email, group);
  }

  const sorted = [...byEmail.values()].sort((a, b) => {
    const aAt = Math.min(
      ...a.packs.map((pack) => pack.at),
      ...a.seats.map((seat) => seat.at)
    );
    const bAt = Math.min(
      ...b.packs.map((pack) => pack.at),
      ...b.seats.map((seat) => seat.at)
    );
    return aAt - bAt;
  });

  const page = sorted.slice(0, limit);
  const groups: UnlinkedBuyerGroup[] = [];

  for (const group of page) {
    const workspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_ownerId", (q) => q.eq("ownerId", `email:${group.email}`))
      .collect();

    groups.push({
      email: group.email,
      packCount: group.packs.length,
      seatCount: group.seats.length,
      workspaceCount: workspaces.filter(
        (workspace) =>
          workspace.deletedAt === undefined && workspace.endedAt === undefined
      ).length,
      remainingSessions: group.packs.reduce(
        (sum, pack) => sum + pack.remainingSessions,
        0
      ),
      totalSessions: group.packs.reduce(
        (sum, pack) => sum + pack.totalSessions,
        0
      ),
      oldestAt: Math.min(
        ...group.packs.map((pack) => pack.at),
        ...group.seats.map((seat) => seat.at)
      ),
      sessionPackIds: group.packs.map((pack) => pack.id),
      seatReservationIds: group.seats.map((seat) => seat.id),
    });
  }

  return {
    groups,
    truncated: sorted.length > limit,
    cutoff,
    matchedEmails: sorted.length,
    matchedPacks: sorted.reduce((sum, group) => sum + group.packs.length, 0),
    matchedSeats: sorted.reduce((sum, group) => sum + group.seats.length, 0),
  };
}

/**
 * Admin list: buyers > 24 h old whose packs/seats still carry the placeholder
 * identity, grouped by address.
 */
export const listUnlinkedBuyers = query({
  args: {
    olderThanMs: v.optional(v.number()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    // No lower clamp: the Admin panel uses the default, and tests (or a
    // deliberate "show everything" review) pass 0.
    const olderThanMs = Math.max(args.olderThanMs ?? DEFAULT_OLDER_THAN_MS, 0);
    const limit = Math.min(Math.max(args.limit ?? 100, 1), MAX_GROUPS);
    const {
      groups,
      truncated,
      cutoff,
      matchedEmails,
      matchedPacks,
      matchedSeats,
    } = await collectGroups(ctx, olderThanMs, limit);

    return {
      generatedAt: Date.now(),
      cutoff,
      totalEmails: matchedEmails,
      totalPacks: matchedPacks,
      totalSeats: matchedSeats,
      truncated,
      groups,
    };
  },
});

/**
 * Links a placeholder identity to a Clerk user **only when the address
 * matches**. The caller (an admin API route) resolves the Clerk user by the
 * same address, and this mutation re-checks any synced `users` row so a buggy
 * or hostile caller cannot attach the packs to a different account.
 */
export const linkUnlinkedBuyer = mutation({
  args: {
    email: v.string(),
    clerkUserId: v.string(),
  },
  handler: async (ctx, args) => {
    const actorId = await requireAdmin(ctx);
    const email = normalizeEmail(args.email);
    const clerkUserId = args.clerkUserId.trim();

    if (!email.includes("@")) throw new Error("Invalid email address");
    if (!clerkUserId.startsWith("user_")) {
      throw new Error("Invalid Clerk user id");
    }

    const synced = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", clerkUserId))
      .first();
    if (synced?.email && normalizeEmail(synced.email) !== email) {
      throw new Error(
        "Refusing to link packs to an account with a different email address"
      );
    }

    const placeholder = `email:${email}`;

    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_userId", (q) => q.eq("userId", placeholder))
      .collect();
    for (const pack of packs) {
      await ctx.db.patch(pack._id, { userId: clerkUserId });
    }

    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_userId", (q) => q.eq("userId", placeholder))
      .collect();
    for (const seat of seats) {
      await ctx.db.patch(seat._id, { userId: clerkUserId });
    }

    const workspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_ownerId", (q) => q.eq("ownerId", placeholder))
      .collect();
    for (const workspace of workspaces) {
      await ctx.db.patch(workspace._id, { ownerId: clerkUserId });
    }

    const linked = {
      sessionPacks: packs.length,
      seatReservations: seats.length,
      workspaces: workspaces.length,
    };

    if (packs.length + seats.length + workspaces.length > 0) {
      await writeAuditLog(ctx, {
        actorId,
        actorRole: "admin",
        action: "unlinked_buyer_linked",
        targetType: "sessionPack",
        targetId: packs[0]?._id ?? placeholderTargetId(email),
        details: `Linked ${email} to ${clerkUserId}: ${linked.sessionPacks} pack(s), ${linked.seatReservations} seat(s), ${linked.workspaces} workspace(s)`,
        metadata: { email, clerkUserId, ...linked },
      });
    }

    return linked;
  },
});

function placeholderTargetId(email: string): string {
  // `targetId` is a free-form string in the audit schema; this case only
  // happens when seats/workspaces exist without a pack.
  return `email:${email}`;
}

/** Bearer/internal collector for the nightly digest (no admin identity). */
export const collectUnlinkedBuyersForDigest = internalQuery({
  args: { olderThanMs: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    // No lower clamp: the Admin panel uses the default, and tests (or a
    // deliberate "show everything" review) pass 0.
    const olderThanMs = Math.max(args.olderThanMs ?? DEFAULT_OLDER_THAN_MS, 0);
    const limit = Math.min(Math.max(args.limit ?? 100, 1), MAX_GROUPS);
    const {
      groups,
      truncated,
      cutoff,
      matchedEmails,
      matchedPacks,
      matchedSeats,
    } = await collectGroups(ctx, olderThanMs, limit);
    return {
      cutoff,
      truncated,
      totalEmails: matchedEmails,
      totalPacks: matchedPacks,
      totalSeats: matchedSeats,
      // The digest deliberately carries no addresses: Discord is not a place
      // for buyer PII. The Admin panel has the list.
      oldestAt: groups.reduce(
        (oldest, group) => Math.min(oldest, group.oldestAt),
        Number.POSITIVE_INFINITY
      ),
    };
  },
});
