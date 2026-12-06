import { internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import { isAdminUser } from "./admin";
import { writeAuditLog } from "./auditLog";
import { migrateNotificationsForUser } from "./notificationsCenter";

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
const MAX_GROUPS = 2000;
/**
 * Hard read cap per table per run. Unlinked buyers are, by definition, guest
 * purchases that never got an account — a small set. The cap keeps a
 * pathological backlog from exceeding Convex's read budget. A capped scan
 * returns `nextCursor`, so the Admin panel (and the digest) can continue past
 * excluded rows instead of re-reading the same window forever.
 */
const MAX_SCAN = 2000;

/**
 * Bounded range for placeholder identities. `;` is the code point after `:`,
 * so every string starting with `email:` sorts inside `[email:, email;)`.
 * Reading that range from `by_userId` / `by_ownerId` returns only the rows we
 * care about, instead of scanning the sales history.
 */
const PLACEHOLDER_PREFIX = "email:";
const PLACEHOLDER_PREFIX_END = "email;";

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
  workspaceIds: string[];
};

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function emailOfPlaceholder(userId: string): string | null {
  if (!userId.startsWith(PLACEHOLDER_PREFIX)) return null;
  const email = normalizeEmail(userId.slice(PLACEHOLDER_PREFIX.length));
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
  workspaces: Array<{ id: string; at: number }>;
};

type CollectOptions = {
  olderThanMs: number;
  limit: number;
  scanLimit?: number;
  /** Continue strictly after this address; returned as `nextCursor`. */
  afterEmail?: string;
};

type CollectResult = {
  groups: UnlinkedBuyerGroup[];
  truncated: boolean;
  /** The display limit cut the eligible groups in this window. */
  displayLimited: boolean;
  cutoff: number;
  nextCursor: string | null;
  matchedEmails: number;
  matchedPacks: number;
  matchedSeats: number;
  oldestAt: number;
};

/**
 * Shared collector for the Admin query and the digest action.
 *
 * All three tables are read through the placeholder range of their owner
 * index (optionally starting after a per-table cursor), so the work is proportional
 * to the unlinked rows rather than to total history, and each read is capped
 * at `scanLimit`. Packs/seats/workspaces are filtered individually: a group
 * appears when at least one artifact is old enough.
 *
 * A capped scan can be filled entirely by excluded rows (refunded packs,
 * released seats, ended workspaces). In that case the page may be empty while
 * `nextCursor` is set; callers must continue rather than conclude there are no
 * buyers. The cursor is the last address in the window and the next request
 * starts strictly after it, so progress is guaranteed and no buyer is skipped.
 */
async function collectGroups(
  ctx: QueryCtx,
  options: CollectOptions
): Promise<CollectResult> {
  const cutoff = Date.now() - options.olderThanMs;
  const scanLimit = Math.min(Math.max(options.scanLimit ?? MAX_SCAN, 1), MAX_SCAN);
  const after = options.afterEmail
    ? `${PLACEHOLDER_PREFIX}${normalizeEmail(options.afterEmail)}`
    : null;

  // Read one extra row per table: it is the only way to tell "exactly at the
  // cap" from "there is more". The extra rows are dropped after the check.
  const takeLimit = scanLimit + 1;
  const [rawPacks, rawSeats, rawWorkspaces] = await Promise.all([
      ctx.db
        .query("sessionPacks")
        .withIndex("by_userId", (q) =>
          (after
            ? q.gt("userId", after)
            : q.gte("userId", PLACEHOLDER_PREFIX)
          ).lt("userId", PLACEHOLDER_PREFIX_END)
        )
        .take(takeLimit),
      ctx.db
        .query("seatReservations")
        .withIndex("by_userId", (q) =>
          (after
            ? q.gt("userId", after)
            : q.gte("userId", PLACEHOLDER_PREFIX)
          ).lt("userId", PLACEHOLDER_PREFIX_END)
        )
        .take(takeLimit),
      ctx.db
        .query("workspaces")
        .withIndex("by_ownerId", (q) =>
          (after
            ? q.gt("ownerId", after)
            : q.gte("ownerId", PLACEHOLDER_PREFIX)
          ).lt("ownerId", PLACEHOLDER_PREFIX_END)
        )
        .take(takeLimit),
    ]);

  const scanCapped =
    rawPacks.length > scanLimit ||
    rawSeats.length > scanLimit ||
    rawWorkspaces.length > scanLimit;

  const placeholderPacks = rawPacks.slice(0, scanLimit);
  const placeholderSeats = rawSeats.slice(0, scanLimit);
  const placeholderWorkspaces = rawWorkspaces.slice(0, scanLimit);



  const byEmail = new Map<string, RawGroup>();

  function groupFor(email: string): RawGroup {
    const existing = byEmail.get(email);
    if (existing) return existing;
    const created: RawGroup = { email, packs: [], seats: [], workspaces: [] };
    byEmail.set(email, created);
    return created;
  }

  for (const pack of placeholderPacks) {
    if (pack.deletedAt !== undefined) continue;
    if (pack.status === "refunded") continue;
    if (pack.purchasedAt > cutoff) continue;
    const email = emailOfPlaceholder(pack.userId);
    if (!email) continue;

    groupFor(email).packs.push({
      id: pack._id,
      remainingSessions: pack.remainingSessions,
      totalSessions: pack.totalSessions,
      at: pack.purchasedAt,
    });
  }

  for (const seat of placeholderSeats) {
    if (seat.status !== "active" && seat.status !== "grace") continue;
    if (seat._creationTime > cutoff) continue;
    const email = emailOfPlaceholder(seat.userId);
    if (!email) continue;

    groupFor(email).seats.push({ id: seat._id, at: seat._creationTime });
  }

  for (const workspace of placeholderWorkspaces) {
    if (workspace.deletedAt !== undefined) continue;
    if (workspace.endedAt !== undefined) continue;
    if (workspace._creationTime > cutoff) continue;
    const email = emailOfPlaceholder(workspace.ownerId);
    if (!email) continue;

    groupFor(email).workspaces.push({
      id: workspace._id,
      at: workspace._creationTime,
    });
  }

  /**
   * One shared cursor, bounded by the **minimum** horizon of the capped
   * tables. The horizon group itself is deferred to the next window, so a
   * window that stopped halfway through one buyer's rows is re-read whole
   * instead of being skipped. Reporting only addresses up to the previous
   * distinct address keeps windows disjoint (no digest double-counting).
   *
   * The one case this cannot split is a single address with more rows than the
   * entire scan cap; such a buyer is reported from the rows read and the
   * cursor moves past it.
   */
  const horizon = (
    capped: boolean,
    rows: Array<{ email: string }>
  ): string | null => {
    if (!capped || rows.length === 0) return null;
    return rows.reduce((max, row) => (row.email > max ? row.email : max), "");
  };
  const packEmails = placeholderPacks
    .map((pack) => emailOfPlaceholder(pack.userId))
    .filter((email): email is string => Boolean(email))
    .map((email) => ({ email }));
  const seatEmails = placeholderSeats
    .map((seat) => emailOfPlaceholder(seat.userId))
    .filter((email): email is string => Boolean(email))
    .map((email) => ({ email }));
  const workspaceEmails = placeholderWorkspaces
    .map((workspace) => emailOfPlaceholder(workspace.ownerId))
    .filter((email): email is string => Boolean(email))
    .map((email) => ({ email }));

  const horizons = [
    horizon(rawPacks.length > scanLimit, packEmails),
    horizon(rawSeats.length > scanLimit, seatEmails),
    horizon(rawWorkspaces.length > scanLimit, workspaceEmails),
  ].filter((value): value is string => Boolean(value));
  const minHorizon =
    horizons.length > 0
      ? horizons.reduce((min, value) => (value < min ? value : min))
      : null;

  const distinctEmails = [
    ...new Set(
      [...packEmails, ...seatEmails, ...workspaceEmails].map(
        (row) => row.email
      )
    ),
  ].sort();
  const nextCursor =
    minHorizon === null
      ? null
      : (() => {
          const smaller = distinctEmails.filter((email) => email < minHorizon);
          return smaller.length > 0
            ? smaller[smaller.length - 1]!
            : minHorizon;
        })();

  const eligible = [...byEmail.values()].filter(
    (group) => nextCursor === null || group.email <= nextCursor
  );
  const sorted = eligible.sort((a, b) => {
    const aAt = Math.min(
      ...a.packs.map((pack) => pack.at),
      ...a.seats.map((seat) => seat.at),
      ...a.workspaces.map((workspace) => workspace.at)
    );
    const bAt = Math.min(
      ...b.packs.map((pack) => pack.at),
      ...b.seats.map((seat) => seat.at),
      ...b.workspaces.map((workspace) => workspace.at)
    );
    return aAt - bAt;
  });

  const page = sorted.slice(0, options.limit);
  const groups: UnlinkedBuyerGroup[] = page.map((group) => ({
    email: group.email,
    packCount: group.packs.length,
    seatCount: group.seats.length,
    workspaceCount: group.workspaces.length,
    remainingSessions: group.packs.reduce(
      (sum, pack) => sum + pack.remainingSessions,
      0
    ),
    totalSessions: group.packs.reduce((sum, pack) => sum + pack.totalSessions, 0),
    oldestAt: Math.min(
      ...group.packs.map((pack) => pack.at),
      ...group.seats.map((seat) => seat.at),
      ...group.workspaces.map((workspace) => workspace.at)
    ),
    sessionPackIds: group.packs.map((pack) => pack.id),
    seatReservationIds: group.seats.map((seat) => seat.id),
    workspaceIds: group.workspaces.map((workspace) => workspace.id),
  }));

  return {
    groups,
    truncated: scanCapped || sorted.length > options.limit,
    displayLimited: sorted.length > options.limit,
    cutoff,
    nextCursor,
    matchedEmails: sorted.length,
    matchedPacks: sorted.reduce((sum, group) => sum + group.packs.length, 0),
    matchedSeats: sorted.reduce((sum, group) => sum + group.seats.length, 0),
    oldestAt:
      sorted.length > 0
        ? Math.min(
            ...sorted.map((group) =>
              Math.min(
                ...group.packs.map((pack) => pack.at),
                ...group.seats.map((seat) => seat.at),
                ...group.workspaces.map((workspace) => workspace.at)
              )
            )
          )
        : Number.POSITIVE_INFINITY,
  };
}

/**
 * Admin list: buyers > 24 h old whose packs/seats/workspaces still carry the
 * placeholder identity, grouped by address. When `nextCursor` is set, call
 * again with `afterEmail` to continue past a capped window.
 */
export const listUnlinkedBuyers = query({
  args: {
    olderThanMs: v.optional(v.number()),
    limit: v.optional(v.number()),
    scanLimit: v.optional(v.number()),
    afterEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);

    // No clamp: negative values mean "include everything" (tests and a
    // deliberate full review); the Admin panel uses the default.
    const olderThanMs = args.olderThanMs ?? DEFAULT_OLDER_THAN_MS;
    const limit = Math.min(Math.max(args.limit ?? 100, 1), MAX_GROUPS);
    const {
      groups,
      truncated,
      displayLimited,
      cutoff,
      nextCursor,
      matchedEmails,
      matchedPacks,
      matchedSeats,
    } = await collectGroups(ctx, {
      olderThanMs,
      limit,
      scanLimit: args.scanLimit,
      afterEmail: args.afterEmail,
    });

    return {
      generatedAt: Date.now(),
      cutoff,
      totalEmails: matchedEmails,
      totalPacks: matchedPacks,
      totalSeats: matchedSeats,
      truncated,
      displayLimited,
      nextCursor,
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

    // The only ownership evidence this mutation can see is the synced `users`
    // row, so require it. Without this, a direct caller could hand in any
    // `user_…` and move a buyer's packs and private workspaces; the route's
    // Clerk lookup is not a security boundary for a public mutation.
    const syncedByUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", clerkUserId))
      .first();
    const synced =
      syncedByUserId ??
      (await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkUserId))
        .first());

    // ConvexError data survives to the client; a plain Error message is
    // redacted in production and the API route would only see "Server Error".
    if (!synced?.email) {
      throw new ConvexError({
        code: "ACCOUNT_NOT_SYNCED",
        message:
          "That account has not signed in yet, so ownership cannot be confirmed. Send a claim email; link again after they sign in.",
      });
    }
    if (normalizeEmail(synced.email) !== email) {
      throw new ConvexError({
        code: "EMAIL_MISMATCH",
        message: "Refusing to link: that account uses a different email address.",
      });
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

    const notificationsMoved = await migrateNotificationsForUser(
      ctx,
      placeholder,
      clerkUserId
    );

    const linked = {
      sessionPacks: packs.length,
      seatReservations: seats.length,
      workspaces: workspaces.length,
      notificationsMoved,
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

/** Internal collector for the nightly digest (no admin identity). */
export const collectUnlinkedBuyersForDigest = internalQuery({
  args: {
    olderThanMs: v.optional(v.number()),
    limit: v.optional(v.number()),
    scanLimit: v.optional(v.number()),
    afterEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // No clamp: negative values mean "include everything" (tests and a
    // deliberate full review); the Admin panel uses the default.
    const olderThanMs = args.olderThanMs ?? DEFAULT_OLDER_THAN_MS;
    const limit = Math.min(Math.max(args.limit ?? 100, 1), MAX_GROUPS);
    const {
      groups,
      truncated,
      displayLimited,
      cutoff,
      nextCursor,
      matchedEmails,
      matchedPacks,
      matchedSeats,
      oldestAt,
    } = await collectGroups(ctx, {
      olderThanMs,
      limit,
      scanLimit: args.scanLimit,
      afterEmail: args.afterEmail,
    });
    return {
      cutoff,
      truncated,
      displayLimited,
      nextCursor,
      totalEmails: matchedEmails,
      totalPacks: matchedPacks,
      totalSeats: matchedSeats,
      // The digest deliberately carries no addresses: Discord is not a place
      // for buyer PII. The Admin panel has the list.
      oldestAt,
    };
  },
});
