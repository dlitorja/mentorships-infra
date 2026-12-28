import { query, mutation, internalQuery, internalMutation, action } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { writeAuditLog } from "./auditLog";
import { isAdminUser } from "./admin";
import {
  getActiveUserForSubject,
  getUserSubjectStatus,
  hasClerkDeletionReceipt,
  isActiveUserDoc,
} from "./lib/activeUser";
import {
  cancelPendingInvitationsForEmails,
  deactivateInstructorsForDeletedUser,
  revokeHdShareLinksForUserIds,
} from "./lib/deletionEffects";

/** Returns a user matching the given email address. */
export const getUserByEmail = query({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", args.email))
      .first();
  },
});

/** Returns a user by their document ID. */
export const getUserById = query({
  args: { id: v.id("users") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Returns a user by their auth userId. Requires admin auth. */
export const getUserByUserId = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    
    const dbUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", user.subject))
      .first();
    
    if (dbUser?.role !== "admin") {
      return null;
    }
    
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
  },
});

/** Returns users matching the given auth userIds. */
export const getUsersByUserIds = query({
  args: { userIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }

    const users = await Promise.all(
      args.userIds.map((userId) =>
        ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first()
      )
    );

    return users.filter((u): u is Doc<"users"> => u !== null);
  },
});

export const getUsersByClerkIds = query({
  args: { userIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    const users = await Promise.all(
      args.userIds.map((userId) =>
        ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first()
      )
    );

    return users.filter((u): u is Doc<"users"> => u !== null);
  },
});

/** Returns all users in the database, paginated. */
export const listUsers = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return { page: [], isDone: true, continueCursor: "" };
    }
    return await ctx.db.query("users").paginate(args.paginationOpts);
  },
});

/** Returns all users with the given role. */
export const getUsersByRole = query({
  args: { role: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("users")
      .withIndex("by_role", (q) =>
        q.eq("role", args.role as Doc<"users">["role"])
      )
      .collect();
  },
});

/**
 * Same as `getUsersByRole` but excludes soft-deleted users (`deletedAt` set)
 * AND users without a matching instructors profile row. Used by open-access
 * video editor flows where the dropdown lists every invited instructor —
 * soft-deleted accounts and accounts without a profile row must not be
 * selectable, because createUpload requires a profile to be present
 * (unless the caller is uploading to their own storage).
 */
export const getActiveUsersByRole = query({
  args: { role: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    const all = await ctx.db
      .query("users")
      .withIndex("by_role", (q) =>
        q.eq("role", args.role as Doc<"users">["role"])
      )
      .collect();
    const active = all.filter((u) => u.deletedAt === undefined);

    if (args.role !== "instructor") {
      return active;
    }

    // The `instructors` profile is optional. huckleberry-drive keys uploads
    // and assignments by `users.userId`; the seeded public profiles
    // (ash-kirk, andrea-sipl, …) are not linked to user rows, and requiring
    // one excluded real, active instructors from assignment dropdowns and
    // made `createUpload`/assignment reject them.
    //
    // If a profile does exist, honor its own soft-delete: profile deletion
    // is independent of user deletion (an admin may decommission the public
    // profile while leaving the users row active), so both the upload and
    // assignment paths reject such targets.
    //
    // Use the by_userId index for each lookup instead of a full-table
    // collect, so the read budget scales with the number of active
    // instructors (typically <100) rather than the entire instructors
    // table (which can grow as soft-deleted profiles accumulate).
    const withProfile = await Promise.all(
      active.map(async (u) => {
        const profile = await ctx.db
          .query("instructors")
          .withIndex("by_userId", (q) => q.eq("userId", u.userId))
          .first();
        if (!profile) return u;
        if (profile.deletedAt !== undefined) return null;
        return u;
      })
    );
    return withProfile.filter((u): u is NonNullable<typeof u> => u !== null);
  },
});

/**
 * Public, self-scoped active-user gate used by server auth helpers.
 * Returns `{ active: true }` only for an authenticated caller whose linked
 * `users` row(s) exist and carry no deletion/revocation marker. Missing
 * identity, missing row, revoked row, or split revoked row all fail closed.
 */
export const getActiveUserGate = query({
  args: {},
  returns: v.object({ active: v.boolean() }),
  handler: async (ctx): Promise<{ active: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return { active: false };
    const user = await getActiveUserForSubject(ctx, identity.subject);
    return { active: user !== null };
  },
});

/**
 * Status variant for middleware: distinguishes `missing` (brand-new/legacy
 * user with no row yet -> must be allowed to finish first sign-in/sync) from
 * `deleted` (explicit deletion/revocation marker -> edge fast-deny). Route and
 * auth-helper gates still fail closed on missing rows.
 */
export const getActiveUserStatus = query({
  args: {},
  returns: v.union(
    v.literal("active"),
    v.literal("deleted"),
    v.literal("missing")
  ),
  handler: async (
    ctx
  ): Promise<"active" | "deleted" | "missing"> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return "missing";
    return await getUserSubjectStatus(ctx, identity.subject);
  },
});

/** Returns the currently authenticated user based on their auth identity. */
export const getCurrentUser = query({
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || !identity.email) {
      return null;
    }
    const email = identity.email;
    // Greptile P1 #14 (PR #905): the calendar (and other UI) calls
    // getCurrentUser. `syncUser` now writes the email lowercased;
    // if we look up the raw Clerk email, a mixed-case new user
    // would silently miss their row.
    //
    // Greptile P1 #18 + P1 #19 (PR #905): legacy mixed-case rows
    // and a different-account normalized row may share an email.
    // The legitimate user's row may not be the FIRST one returned
    // by the by_email index — we must scan ALL matching rows for
    // one owned by the caller before treating the email as a
    // conflict.
    const normalizedEmail = email.trim().toLowerCase();
    const lookups: Array<Promise<Doc<"users">[]>> = [
      ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
        .collect(),
    ];
    if (normalizedEmail !== email) {
      lookups.push(
        ctx.db
          .query("users")
          .withIndex("by_email", (q) => q.eq("email", email))
          .collect(),
      );
    }
    let foundOwned = false;
    for (const lookup of lookups) {
      const rows = await lookup;
      const ownedRows = rows.filter((row) =>
        isOwnedByIdentity(row, identity.subject)
      );
      if (ownedRows.length === 0) continue;
      foundOwned = true;
      // Fail closed if any owned row carries a deletion/revocation marker.
      if (ownedRows.some((row) => !isActiveUserDoc(row))) return null;
      return ownedRows[0];
    }
    if (!foundOwned) {
      // Identity-keyed rows may exist even when the Clerk email changed or
      // the row is soft/hard-deleted; never fall through to a deleted row.
      const byIdentity = await getActiveUserForSubject(ctx, identity.subject);
      return byIdentity;
    }
    return null;
  },
});

/**
 * Creates a new user if one doesn't already exist with the given email.
 * Used for backfills and admin tooling; does not enforce role semantics beyond insertion.
 *
 * Internal-only (security sweep F1). This was a public `mutation` that
 * accepted a client-supplied `role` — including `"admin"` — and an
 * optional `clerkId`, so anyone holding the deployment URL could insert
 * an admin row that `admin.ts:isAdminUser` then trusts. Server callers now
 * go through the bearer-gated `POST /users/create` httpAction
 * (`convex/http.ts`); migration and seed scripts use
 * `npx convex run users:createUser`.
 *
 * Do not convert this back to a public `mutation`.
 */
export const createUser = internalMutation({
  args: {
    userId: v.string(),
    email: v.string(),
    clerkId: v.optional(v.string()),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    role: v.optional(v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor"))),
    timeZone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Guest checkout writes the Clerk id as the Convex `userId` but used to
    // omit `clerkId`, so the row carried a `placeholder_…` link while the
    // order, pack, and workspace all pointed at the real Clerk subject. Look up
    // by the canonical identifiers first, repair the link, and only fall back
    // to email so an existing row is never duplicated.
    const email = args.email.trim().toLowerCase();
    const clerkId =
      args.clerkId ??
      (args.userId.startsWith("user_")
        ? args.userId
        : `placeholder_${args.userId}`);

    // No resurrection after Clerk user.deleted: reject before any lookup,
    // update, or insert when a deterministic deletion receipt exists.
    if (
      (await hasClerkDeletionReceipt(ctx, args.userId)) ||
      (clerkId !== args.userId &&
        (await hasClerkDeletionReceipt(ctx, clerkId)))
    ) {
      throw new Error(
        "Account has been deleted and cannot be recreated after a Clerk deletion receipt",
      );
    }

    const existing =
      (await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", args.userId))
        .first()) ??
      (await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkId))
        .first()) ??
      (await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", email))
        .first());

    if (existing) {
      if (!isActiveUserDoc(existing)) {
        // Never mutate or resurrect a deleted/revoked account via tooling.
        throw new Error(
          "Account has been deleted and cannot be recreated after a Clerk deletion receipt",
        );
      }
      const patch: {
        clerkId?: string;
        firstName?: string;
        lastName?: string;
        role?: "student" | "instructor" | "admin" | "video_editor";
      } = {};

      // Never overwrite a real Clerk link; only upgrade a placeholder.
      if (
        args.clerkId &&
        existing.clerkId !== args.clerkId &&
        existing.clerkId.startsWith("placeholder_")
      ) {
        patch.clerkId = args.clerkId;
      }
      if (!existing.firstName && args.firstName) patch.firstName = args.firstName;
      if (!existing.lastName && args.lastName) patch.lastName = args.lastName;
      if (!existing.role && args.role) patch.role = args.role;

      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(existing._id, patch);
      }
      return existing._id;
    }

    return await ctx.db.insert("users", {
      userId: args.userId,
      email,
      clerkId,
      ...(args.firstName !== undefined ? { firstName: args.firstName } : {}),
      ...(args.lastName !== undefined ? { lastName: args.lastName } : {}),
      ...(args.role !== undefined ? { role: args.role } : {}),
      ...(args.timeZone !== undefined ? { timeZone: args.timeZone } : {}),
    });
  },
});

/** Service-only deleted-by-email check for guest checkout preflight. */
export const hasDeletedUserForEmail = internalQuery({
  args: { email: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args): Promise<boolean> => {
    const normalized = args.email.trim().toLowerCase();
    if (!normalized) return false;
    const rows = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", normalized))
      .collect();
    return rows.some((row) => !isActiveUserDoc(row));
  },
});

/** Updates the authenticated user's own profile fields and returns the updated document.
 *  Requires the caller to be authenticated and the target user to be their own record.
 *  Does not accept role changes; use updateUserRole for admin-managed role changes.
 */
export const updateUser = mutation({
  args: {
    id: v.id("users"),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    timeZone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { id, ...updates } = args;

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized");
    }

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser._id !== id) {
      throw new Error("Unauthorized");
    }

    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/**
 * PR #4: set a single key on `notificationPreferences`.
 *
 * Authorization: the caller must (a) be authenticated, (b) own
 * the user record being updated, and (c) be eligible to write
 * notification preferences. Eligibility is:
 *
 *   - `role === "student"` — explicit student.
 *   - `role === undefined` — legacy record, NOT YET classified.
 *     `syncUser` can preserve an undefined role on records
 *     created before role assignment was enforced (Greptile
 *     R3 P1). The UI surfaces the toggle to these users via
 *     Clerk-derived workspace role, so blocking them at the
 *     backend would create a UX dead-end. The migration
 *     `backfillNotificationPreferences` stamps their `role`
 *     after classifying via workspace ownership; once it runs,
 *     no undefined roles remain and this branch is never hit.
 *
 * Anything else (`instructor` / `admin` / `video_editor` /
 * `support`) — rejected with "Only students can save
 * notification preferences". Recording-ready email is meaningful
 * only for students, so writing the preference for any other
 * role would be dead data.
 *
 * Future keys with broader audiences will need either a per-key
 * role whitelist or a dedicated mutation — see `ALLOWED_KEYS`
 * below.
 *
 * The `key` argument is a free-form string but validated against
 * a server-side whitelist so a client cannot pollute the
 * preference blob. Adding a new key = append to `ALLOWED_KEYS`
 * here. The value is type-checked by Convex's `v.boolean()`.
 *
 * Existing keys are preserved: the new value is shallow-merged
 * into the existing blob, so future toggles (e.g.,
 * `inAppBannerDismissed`) won't be wiped when the user changes
 * the recording-ready toggle.
 */
const ALLOWED_KEYS: ReadonlyArray<string> = ["recordingReadyEmail"];

/**
 * Greptile P1 #16 + P1 #17 (PR #905): account-link check used by
 * syncUser and getCurrentUser. A row belongs to the caller if
 * ANY of:
 *
 *   - `clerkId === identity.subject` — proven Clerk link (the
 *     normal case for rows written by syncUser/seed-role).
 *   - `userId === identity.subject` where `userId` is Clerk-format
 *     (`user_…`) — the caller's primary account id. This stays
 *     authoritative when `clerkId` points at a different account,
 *     which happens when a Clerk account is recreated: `userId` is
 *     the live id and `clerkId` still holds the deleted one. The
 *     normal syncUser patch rewrites `clerkId` to the live subject
 *     so this branch converges.
 *   - `clerkId.startsWith("migrated_") && userId === identity.subject`
 *     — a row written by the historical migration script that
 *     carried the user's real Clerk userId as `userId` but
 *     marked `clerkId` as "migrated_<userId>" until the user
 *     authenticated for the first time. A subsequent syncUser
 *     claim patches `clerkId` to the real subject so this branch
 *     is one-shot.
 *   - `clerkId.startsWith("placeholder_") && userId === identity.subject`
 *     — `createUser` (admin-tooling path) writes
 *     "placeholder_<userId>" as clerkId when no Clerk link has
 *     been established yet. Same one-shot semantics.
 *
 * Anything else (clerkId set to someone else's ID and a `userId`
 * that does not match the subject, clerkId null with a non-matching
 * or non-Clerk `userId`) means the email is in use by another
 * account — refuse.
 */
const CLERK_USER_ID_PATTERN = /^user_[a-zA-Z0-9]+$/;

function isOwnedByIdentity(
  row: Pick<Doc<"users">, "clerkId" | "userId">,
  identitySubject: string,
): boolean {
  if (row.clerkId === identitySubject) return true;
  if (typeof row.userId !== "string" || row.userId !== identitySubject) {
    return false;
  }
  // The primary `userId` matching the caller's Clerk subject is unambiguous
  // ownership, even when `clerkId` points at a different account. Production
  // has rows whose Clerk account was recreated: `userId` holds the live
  // `user_…` id while `clerkId` still holds the since-deleted one. Refusing
  // those rows locked the real owner out of `syncUser` (every profile-image
  // upload 500'd for the admin account).
  if (CLERK_USER_ID_PATTERN.test(row.userId)) return true;
  // Legacy migration rows: the old `userId` was the owning account while
  // `clerkId` carried a placeholder until the real link was written.
  return (
    typeof row.clerkId === "string" &&
    (row.clerkId.startsWith("migrated_") ||
      row.clerkId.startsWith("placeholder_"))
  );
}

/**
 * Resolve the caller's own `users` row from a Clerk identity subject.
 *
 * `userId` holds the primary Clerk id (apps/platform) and `clerkId` holds the
 * secondary id from a separate Clerk application (apps/huckleberry-drive).
 * A caller authenticated through the secondary app only matches `clerkId`,
 * so every caller-identity gate must fall back to that index. Without the
 * fallback a legitimately-linked drive admin is treated as a non-admin.
 */
async function getUserForSubject(
  ctx: QueryCtx | MutationCtx,
  subject: string,
): Promise<Doc<"users"> | null> {
  // Central fail-closed active-user resolution: rejects soft-deleted,
  // hard-deleted, auth-revoked, or split rows when any linked row is revoked.
  return await getActiveUserForSubject(ctx, subject);
}

export const setNotificationPreference = mutation({
  args: {
    key: v.string(),
    value: v.boolean(),
  },
  handler: async (ctx, args): Promise<{ ok: true; notificationPreferences: unknown }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);
    if (!currentUser) throw new Error("Unauthorized");

    const isExplicitStudent = currentUser.role === "student";
    const isLegacyUnclassified = currentUser.role === undefined;
    if (!isExplicitStudent && !isLegacyUnclassified) {
      throw new Error(
        "Only students can save notification preferences"
      );
    }

    if (!ALLOWED_KEYS.includes(args.key)) {
      throw new Error(
        `Unsupported notification preference key: ${args.key}. Allowed: ${ALLOWED_KEYS.join(", ")}`
      );
    }

    const existing = currentUser.notificationPreferences;
    const merged: Record<string, unknown> =
      existing && typeof existing === "object" && !Array.isArray(existing)
        ? { ...(existing as Record<string, unknown>) }
        : {};
    merged[args.key] = args.value;

    await ctx.db.patch(currentUser._id, {
      notificationPreferences: merged,
    });
    return { ok: true, notificationPreferences: merged };
  },
});

/**
 * Hard-deletes a user document by ID.
 *
 * Defense in depth:
 * - `internalMutation` removes the public attack surface; only callable from
 *   other Convex functions (cron, action, another internalMutation).
 * - The `isAdminUser` check is also enforced as a sanity guard in case the
 *   function is invoked from a context that does have `ctx.auth` populated.
 *
 * Original implementation was a public `mutation` with no auth gate, which
 * was flagged as a residual security finding after PR #902. The doc comment
 * promised "Requires admin auth." but the handler did not enforce it.
 */
export const deleteUser = internalMutation({
  args: { id: v.id("users") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (identity && !(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden");
    }
    await ctx.db.delete(args.id);
  },
});

/**
 * Syncs the current authenticated user's profile into Convex.
 * - If a record exists, updates basic fields (name/timezone) and may adjust role subject to guards.
 * - If no record exists, inserts a new user with a safe default role.
 *
 * Role handling hardening:
 * - A client-supplied role never elevates to admin; only preserves admin if
 *   already set on the existing record.
 * - On INSERT only, an email in the server-side `ADMIN_EMAILS` allowlist is
 *   seeded as admin. This is the trusted bootstrap path for a fresh
 *   environment (staging) and matches the allowlist already used by
 *   `waitlist.ts`; existing rows are never elevated by a later sync.
 * - Allows role "instructor" only when an instructor document exists for this user.
 * - Allows non-privileged roles (student, video_editor) changes.
 */
export const syncUser = mutation({
  args: {
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    role: v.optional(v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor"))),
    timeZone: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const email = identity.email;
    if (!email) throw new Error("User email not found in auth identity");

    // HUC-75: capture the browser-detected IANA timezone on the first
    // authenticated sync so a brand-new user has a timezone without being
    // sent to the Settings/Set Your Timezone prompt. Ignore malformed values
    // and never overwrite a timezone the user already saved.
    const requestedTimeZone = (() => {
      const trimmed = args.timeZone?.trim();
      if (!trimmed || trimmed.length > 64) return undefined;
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: trimmed }).format(new Date());
        return trimmed;
      } catch {
        return undefined;
      }
    })();

    // Greptile P1 #11 (PR #904 follow-up): normalize the email
    // before the by_email lookup. `bootstrapAdminRoleOnce` (and
    // `migrateUser`) persist emails in lowercased+trimmed form so
    // a `syncUser` lookup matches; without this, a mixed-case email
    // (e.g. "Admin@Example.COM") would miss the bootstrap row and
    // insert a duplicate row.
    const normalizedEmail = email.trim().toLowerCase();

    // No-resurrection / out-of-order deletion: once a Clerk deletion
    // receipt exists for this identity, refuse every sync/profile write.
    if (await hasClerkDeletionReceipt(ctx, identity.subject)) {
      throw new Error("Account has been deleted and cannot be restored by sync");
    }

    // Fail closed if ANY identity-linked row is already deleted/revoked.
    const identityRowsById = new Map<string, Doc<"users">>();
    for (const rows of await Promise.all([
      ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .collect(),
      ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
        .collect(),
    ])) {
      for (const row of rows) identityRowsById.set(row._id, row);
    }
    if ([...identityRowsById.values()].some((row) => !isActiveUserDoc(row))) {
      throw new Error("Account has been deleted and cannot be restored by sync");
    }

    // Greptile P1 #12 (PR #905, security): account-linking refusal.
    // Look up the row by NORMALIZED email first (handles rows written
    // after normalization). If not found, also try the raw email
    // (handles legacy rows written before normalization).
    //
    // Greptile P1 #18 + P1 #19 (PR #905): legacy mixed-case rows
    // and a different-account normalized row may share an email.
    // The legitimate user's row may not be the FIRST one returned
    // by the by_email index — we must scan ALL matching rows for
    // one owned by the caller before treating the email as a
    // conflict.
    const ownedByNormalized = (
      await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
        .collect()
    ).find((row) => isOwnedByIdentity(row, identity.subject));
    let existingByEmail: Doc<"users"> | null = ownedByNormalized ?? null;
    if (!existingByEmail && normalizedEmail !== email) {
      const ownedByRaw = (
        await ctx.db
          .query("users")
          .withIndex("by_email", (q) => q.eq("email", email))
          .collect()
      ).find((row) => isOwnedByIdentity(row, identity.subject));
      existingByEmail = ownedByRaw ?? null;
    }

    // No owned row by either lookup. If ANY row exists for this
    // email (normalized OR raw), the email is in use by another
    // account — refuse.
    if (!existingByEmail) {
      const allNormalized = await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
        .collect();
      if (allNormalized.length > 0) {
        if (allNormalized.some((row) => !isActiveUserDoc(row))) {
          throw new Error("Account has been deleted and cannot be restored by sync");
        }
        throw new Error(
          "Refusing to link: this email is already associated with a different Clerk account. Contact support if this is your account.",
        );
      }
      if (normalizedEmail !== email) {
        const allRaw = await ctx.db
          .query("users")
          .withIndex("by_email", (q) => q.eq("email", email))
          .collect();
        if (allRaw.length > 0) {
          if (allRaw.some((row) => !isActiveUserDoc(row))) {
            throw new Error("Account has been deleted and cannot be restored by sync");
          }
          throw new Error(
            "Refusing to link: this email is already associated with a different Clerk account. Contact support if this is your account.",
          );
        }
      }
    }

    if (existingByEmail) {
      if (!isActiveUserDoc(existingByEmail)) {
        throw new Error("Account has been deleted and cannot be restored by sync");
      }
      // `clerkId` doubles as the link to a *second* Clerk application
      // (apps/huckleberry-drive). The primary `userId` stays the
      // apps/platform identity, so overwriting `clerkId` with the
      // platform subject here silently unlinks the drive account and
      // locks that user out of Huckleberry Drive on their next visit to
      // the platform. Only claim `clerkId` when it is a placeholder or
      // already ours; a different real id belongs to another app.
      //
      // A recreated Clerk account can leave a stale (deleted) id in
      // `clerkId`; `isOwnedByIdentity` already trusts the live `userId`
      // in that case, so preserving the value cannot lock the owner
      // out. Re-keying it is a separate, explicit migration.
      const existingClerkId = existingByEmail.clerkId;
      const shouldClaimClerkId =
        existingClerkId === identity.subject ||
        typeof existingClerkId !== "string" ||
        existingClerkId.startsWith("migrated_") ||
        existingClerkId.startsWith("placeholder_");

      const updates: Partial<Doc<"users">> = {
        userId: identity.subject,
        ...(shouldClaimClerkId ? { clerkId: identity.subject } : {}),
        firstName: args.firstName ?? existingByEmail.firstName,
        lastName: args.lastName ?? existingByEmail.lastName,
        timeZone: existingByEmail.timeZone ?? requestedTimeZone,
      };

      // Harden role updates: prevent privilege escalation from
      // clients AND privilege/role downgrades across ALL trusted
      // roles (admin, instructor, video_editor, student). The
      // /api/auth/sync route forwards Clerk's publicMetadata.role
      // verbatim; if any role assignment happened outside Clerk
      // metadata (admin via setUserRoleTrusted, video_editor via
      // admin grant, instructor re-elevated from a prior student)
      // the next /api/auth/sync POST would otherwise stomp the
      // trusted assignment with whatever stale role Clerk still
      // claims.
      //
      // Rule: client-side sync only ever sets role to `requested`
      // when `currentRole` is undefined (legacy / unassigned) OR
      // matches `requested` (idempotent re-sync). Any other
      // current value is treated as a trusted assignment and is
      // preserved — role changes flow through `setUserRoleTrusted`
      // so the audit log records them.
      if (args.role) {
        const requested = args.role;

        // Fetch current role (may be undefined on legacy docs)
        const currentRole = existingByEmail.role as Doc<"users">["role"] | undefined;

        if (requested === "admin") {
          // Only allow setting to admin if already admin (idempotent) —
          // no escalation here, and no demotion-from-admin via
          // client-side sync.
          if (currentRole === "admin") {
            updates.role = currentRole;
          }
        } else if (requested === "instructor") {
          // Allow instructor role only when (a) we already have an
          // `instructors` row for this user (the privilege leash),
          // and (b) the current role is undefined (legacy / first
          // assignment) or already instructor (idempotent re-sync).
          // Otherwise the current role is a trusted assignment from
          // `setUserRoleTrusted` (admin / video_editor / student)
          // and we keep it.
          const hasInstructor = await ctx.db
            .query("instructors")
            .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
            .first();
          if (
            hasInstructor &&
            (currentRole === undefined || currentRole === "instructor")
          ) {
            updates.role = "instructor";
          }
        } else if (requested === "student" || requested === "video_editor") {
          // First-time assignment (currentRole === undefined)
          // or idempotent re-sync (currentRole === requested).
          // Any other currentRole is a trusted assignment and is
          // preserved — syncUser cannot demote video_editor or
          // instructor or admin via stale Clerk metadata.
          if (currentRole === undefined || currentRole === requested) {
            updates.role = requested;
          }
        }
      }

      await ctx.db.patch(existingByEmail._id, updates);
      return await ctx.db.get(existingByEmail._id);
    }

    // A Clerk email change arrives before the queued email-update event, so
    // the by_email lookups above miss the caller's existing row. Without this
    // check the old row is orphaned and a second row is inserted for the same
    // subject — which would let an existing account re-bootstrap as admin via
    // the ADMIN_EMAILS insert path. Patch the identity-owned row instead; its
    // role is preserved (no elevation).
    const existingByIdentity =
      (await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first()) ??
      (await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
        .first());

    if (existingByIdentity) {
      if (!isActiveUserDoc(existingByIdentity)) {
        throw new Error("Account has been deleted and cannot be restored by sync");
      }
      // Mirror `syncClerkProfile`'s previous-email fan-out: split onboarding
      // rows can carry the old address under a placeholder identity, and the
      // queued Clerk profile sync finds them by the old email on the
      // identity-linked rows. Moving only this row would strand those rows on
      // the old address and drop them out of lookups by the new one.
      const previousEmail = existingByIdentity.email.trim().toLowerCase();
      if (previousEmail && previousEmail !== normalizedEmail) {
        const splitRows = await ctx.db
          .query("users")
          .withIndex("by_email", (q) => q.eq("email", previousEmail))
          .collect();
        await Promise.all(
          splitRows.map((row) =>
            ctx.db.patch(row._id, { email: normalizedEmail })
          )
        );
      }

      await ctx.db.patch(existingByIdentity._id, {
        email: normalizedEmail,
        // Do not overwrite a linked Clerk identity: `userId` and `clerkId`
        // can legitimately differ (e.g. a Drive-linked account). Only fill an
        // empty clerkId; erasing it makes the row unfindable from Drive.
        ...(existingByIdentity.clerkId
          ? {}
          : { clerkId: identity.subject }),
        firstName: args.firstName ?? existingByIdentity.firstName,
        lastName: args.lastName ?? existingByIdentity.lastName,
        timeZone: existingByIdentity.timeZone ?? requestedTimeZone,
      });
      return await ctx.db.get(existingByIdentity._id);
    }

    // New insert: a client-supplied role never creates an admin. The
    // exception is the server-side ADMIN_EMAILS allowlist: a verified Clerk
    // email in that list is the trusted bootstrap for a fresh environment.
    // Existing rows are handled above and are never elevated here.
    const adminAllowlist = (process.env.ADMIN_EMAILS ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);

    let insertRole: Doc<"users">["role"] = "student";
    if (adminAllowlist.includes(normalizedEmail)) {
      insertRole = "admin";
    } else if (args.role === "instructor") {
      const hasInstructor = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
        .first();
      if (hasInstructor) insertRole = "instructor" as const;
    } else if (args.role === "video_editor") {
      insertRole = "video_editor" as const;
    }

    const id = await ctx.db.insert("users", {
      userId: identity.subject,
      // Greptile P1 #11 (PR #904 follow-up): insert with the
      // normalized email so future lookups match.
      email: normalizedEmail,
      clerkId: identity.subject,
      firstName: args.firstName,
      lastName: args.lastName,
      role: insertRole,
      timeZone: requestedTimeZone,
    });

    const inserted = await ctx.db.get(id);
    if (!inserted) throw new Error("Failed to create user");
    return inserted;
  },
});

export const migrateUser = internalMutation({
  args: {
    userId: v.string(),
    email: v.string(),
    role: v.optional(v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor"))),
    timeZone: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    // Greptile P1 #13 (PR #905): normalize the email on write so
    // legacy rows written after this fix are findable by syncUser
    // (which looks up lowercased). Rows written BEFORE this fix
    // keep their mixed-case email; syncUser/getCurrentUser fall
    // back to a raw lookup for those.
    const normalizedEmail = args.email.trim().toLowerCase();

    const existingByUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (existingByUserId) {
      const updates: Partial<Doc<"users">> = {
        email: normalizedEmail,
        role: args.role ?? existingByUserId.role,
        timeZone: args.timeZone ?? existingByUserId.timeZone,
      };
      await ctx.db.patch(existingByUserId._id, updates);
      return { action: "updated", id: existingByUserId._id };
    }

    const id = await ctx.db.insert("users", {
      userId: args.userId,
      email: normalizedEmail,
      // Greptile P1 #16 (PR #905): use the real Clerk userId as
      // clerkId instead of a "migrated_" prefix. The historical
      // migration script ran before accounts linked to Convex
      // through Clerk, so the prefix was a placeholder for
      // "not yet linked to a live Clerk webhook". Accounts created
      // here now go through syncUser immediately, so the prefix
      // would just block isOwnedByIdentity's fast path. Existing
      // rows still carrying the prefix are recognized by the
      // migrated_* branch of isOwnedByIdentity.
      clerkId: args.userId,
      role: args.role ?? "student",
      timeZone: args.timeZone,
      firstName: undefined,
      lastName: undefined,
    });

    return { action: "inserted", id };
  },
});

// Internal-only mutation to set a user's role. Intended to be called from
// server-verified actions that have already authenticated the request.
//
// When `audit` is provided, the mutation writes a single audit row
// using the caller-supplied action/target/details/metadata instead of
// the default "set_user_role" row. This keeps the role change and its
// audit record in the same transaction (no orphaned role change with a
// missing audit row, no double audit rows).
export const setUserRoleTrusted = internalMutation({
  args: {
    userId: v.string(),
    role: v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor")),
    actorId: v.optional(v.string()),
    actorRole: v.optional(v.union(v.literal("admin"), v.literal("support"), v.literal("instructor"), v.literal("student"), v.literal("system"))),
    audit: v.optional(v.object({
      action: v.string(),
      targetType: v.string(),
      targetId: v.string(),
      details: v.optional(v.string()),
      metadata: v.optional(v.record(v.string(), v.any())),
    })),
    /**
     * Greptile P1 (ninth pass, follow-up): when set, the mutation
     * refuses to overwrite an existing elevated role
     * (admin / video_editor / support) with a lower one. Same
     * transaction as the patch (read + check + write are inside
     * the same Convex handler), so an admin grant committed
     * inside the gap between this mutation and a separate
     * `runQuery` check cannot be silently overwritten. The
     * refusal raises a tagged error
     * `ELEVATED_ROLE_PRESERVED:<json>` which the calling
     * httpAction translates into a 409 + preserved shape.
     *
     * Default `false` preserves pre-PP semantics for every
     * existing caller (auth-sync, admin-self-elevation, internal).
     * Only `httpOpsRepairSetUserRole` opts in.
     */
    enforceElevatedPreservation: v.optional(v.boolean()),
    /**
     * Greptile P1 (tenth pass, follow-up): for the insert path,
     * `users.email` is a required string in the schema. The
     * mutation's identity-derived email fallback worked for
     * authenticated callers (auth-sync, admin-self-elevation),
     * but httpOpsRepairSetUserRole runs on a bearer-only request
     * with no Clerk identity. To allow the legacy repair script
     * (`apps/platform/scripts/claim-instructor-role.mts`) to be
     * the FIRST write that materializes a users row for an
     * adopted-by-Clerk-email instructor, callers can pass email
     * explicitly. Falls back to identity email if not supplied.
     *
     * For pre-existing callers (auth-sync that always has
     * identity), behavior is unchanged. Only the ops endpoint
     * passes email from the script-supplied Clerk user lookup.
     */
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const ELEVATED_ROLES = new Set(["admin", "video_editor", "support"]);
    // Greptile P1 (eleventh pass, follow-up): `users` has two
    // identity indexes (`by_userId`, `by_clerkId`). For migrated or
    // legacy-linked users these can diverge. Looking up only by
    // by_userId would miss a row whose `userId` is some other id
    // but whose `clerkId` matches args.userId, and then we would
    // INSERT a competing row instead of patching the existing
    // admin/instructor row -- losing the user's elevated access.
    // Try by_userId first (canonical case); fall back to by_clerkId
    // for the linked-account case.
    //
    // Greptile P1 (twelfth pass, follow-up): when the row is found
    // via the by_clerkId fallback, `existing.userId` is the LEGACY
    // primary account ID (e.g. "A"), distinct from the new Clerk ID
    // ("B") passed in `args.userId`. The previous patch did
    // `userId: args.userId` unconditionally -- which rebound A to B
    // and lost the row at the original primary id. Downstream
    // `by_userId("A")` lookups would miss and protected routes
    // would 403. Track which path found the row; preserve the
    // existing userId in the by_clerkId-found case. Changing the
    // primary account ID needs a separate explicit migration.
    let existing = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    let foundByClerkIdOnly = false;
    if (!existing) {
      const linkedByClerk = await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", args.userId))
        .first();
      if (linkedByClerk) {
        existing = linkedByClerk;
        foundByClerkIdOnly = true;
      }
    }

    if (args.enforceElevatedPreservation && existing) {
      const currentRole = existing.role;
      const requestElevated = ELEVATED_ROLES.has(args.role);
      const existingElevated =
        typeof currentRole === "string" && ELEVATED_ROLES.has(currentRole);
      if (existingElevated && !requestElevated) {
        // Tag the message so httpOpsRepairSetUserRole can parse it
        // back into a 409 + preserved shape. The mutation boundary is
        // the only thing visible; Convex executes the whole handler
        // as a single transaction, so no other mutation can interleave
        // between this check and the (skipped) patch below.
        throw new Error(
          `ELEVATED_ROLE_PRESERVED:${JSON.stringify({
            currentRole,
            requestedRole: args.role,
          })}`,
        );
      }
    }

    if (existing) {
      const previousRole = existing.role;
      // Greptile P1 (twelfth pass): patch only what is actually
      // authoritative for this row. userId and clerkId are NOT
      // rewritten — in the canonical (by_userId hit) case both
      // already equal args.userId; in the by_clerkId-only fallback
      // case we explicitly preserve the existing primary id to
      // avoid orphaning the row at its real primary lookup.
      await ctx.db.patch(existing._id, {
        role: args.role,
        ...(foundByClerkIdOnly
          ? { clerkId: args.userId }
          : {}),
      });
      if (args.audit) {
        await writeAuditLog(ctx, {
          actorId: args.actorId ?? "system",
          actorRole: args.actorRole ?? "system",
          action: args.audit.action,
          targetType: args.audit.targetType,
          targetId: args.audit.targetId,
          details: args.audit.details,
          metadata: args.audit.metadata,
        });
      } else {
        await writeAuditLog(ctx, {
          actorId: args.actorId ?? "system",
          actorRole: args.actorRole ?? "system",
          action: "set_user_role",
          targetType: "user",
          targetId: args.userId,
          details: `Role changed from ${previousRole ?? "unset"} to ${args.role}`,
          metadata: { previousRole, newRole: args.role },
        });
      }
      return await ctx.db.get(existing._id);
    }

    const identity = await ctx.auth.getUserIdentity();
    const identityEmail = identity?.email;
    // Greptile P1 (tenth pass): `users.email` is v.string() (required).
    // Prefer caller-supplied email (allows the ops repair script to
    // synthesize the row from a Clerk user with no Convex presence),
    // fall back to the auth identity's email when the caller didn't
    // supply one. If both are missing, the schema would reject the
    // insert with an unhelpful Convex validator error; instead throw
    // a tagged `MISSING_EMAIL_REQUIRED` error so the httpAction can
    // translate to a clean 400 with guidance.
    if (!args.email && !identityEmail) {
      throw new Error(
        "MISSING_EMAIL_REQUIRED:users.email is a required string in the schema; pass `email` from the caller (e.g. the ops-script's Clerk user lookup) or run a sync first to attach an identity email.",
      );
    }
    // Greptile P1 (sixteenth pass, follow-up): normalize the email
    // before save. `syncUser` (and other writers in the codebase)
    // canonicalize the lookup key as `trim().toLowerCase()`. If we
    // save the Clerk-supplied email unchanged (e.g. `Teacher@
    // Example.com`), the next syncUser misses the row and inserts
    // a second one with the normalized key -- creating a
    // duplicate-user data pollution. Trim + lowercase here matches
    // the rest of the codebase and is the safe, idempotent choice
    // for a here-and-now repair script.
    const resolvedEmail =
      (args.email ?? identityEmail ?? "").trim().toLowerCase();

    // Greptile P1 (twenty-first pass, follow-up): an email
    // conflict guard. `users.by_email` is indexed but NOT unique,
    // so it's possible for a legacy row to already exist with the
    // same email but a DIFFERENT (userId, clerkId) pair -- e.g. a
    // legacy signed-up-by-email student whose Clerk user_id is
    // also a real Clerk user that the ops repair script is now
    // claiming instructor role for. Inserting a fresh users row
    // in this case creates a competing record: the
    // /users/ops-set-role caller sees the new row, but email-only
    // reads (e.g. adminOnboarding.by_email) select the legacy row,
    // and the user's own updateUser calls hit the new row's ID
    // while student-session logic still targets the legacy row.
    //
    // Refuse the insert here and surface a tagged error so the
    // ops script / HTTP layer can decide whether to merge,
    // re-link, or leave for manual reconciliation.
    const conflictingByEmailRows = await ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", resolvedEmail))
      .collect();
    const conflictingOther = conflictingByEmailRows.find(
      (row) =>
        row.userId !== args.userId || (row.clerkId ?? "") !== args.userId,
    );
    if (conflictingOther) {
      throw new Error(
        `EMAIL_BELONGS_TO_ANOTHER_USER:${JSON.stringify({
          attemptedUserId: args.userId,
          attemptedEmail: resolvedEmail,
          existingUserId: conflictingOther.userId,
          existingClerkId: conflictingOther.clerkId ?? null,
          existingRole: conflictingOther.role ?? null,
        })}`,
      );
    }

    const id = await ctx.db.insert("users", {
      userId: args.userId,
      email: resolvedEmail,
      clerkId: args.userId,
      role: args.role,
    } as Partial<Doc<"users">> as any);
    const inserted = await ctx.db.get(id);
    if (!inserted) throw new Error("Failed to set role");
    if (args.audit) {
      await writeAuditLog(ctx, {
        actorId: args.actorId ?? "system",
        actorRole: args.actorRole ?? "system",
        action: args.audit.action,
        targetType: args.audit.targetType,
        targetId: args.audit.targetId,
        details: args.audit.details,
        metadata: args.audit.metadata,
      });
    } else {
      await writeAuditLog(ctx, {
        actorId: args.actorId ?? "system",
        actorRole: args.actorRole ?? "system",
        action: "set_user_role",
        targetType: "user",
        targetId: args.userId,
        details: `User created with role ${args.role}`,
        metadata: { previousRole: null, newRole: args.role },
      });
    }
    return inserted;
  },
});

/**
 * Greptile P1 #2 (PR #904): atomic first-time admin bootstrap.
 *
 * Replaces the multi-call dance the seed-role HTTP route used to do
 * (fetchQuery precondition → `syncUser` insert → `/users/set-role`
 * write). The old shape had a race: between the precondition read and
 * the role write, another admin could create a row with a non-admin
 * role, and the bootstrap would silently overwrite it to `admin`.
 *
 * This mutation performs the precondition check AND the role write
 * inside one Convex transaction. Concurrent admins writing a
 * non-admin role either commit first (this mutation then sees the
 * existing row and aborts) or commit after (this mutation's insert
 * blocks them).
 *
 * Greptile P2 #3: distinguishes "row absent" from "row present with
 * role undefined". An existing row is rejected even if its role has
 * not yet been set — bootstrap is only for genuinely first-time
 * admins, and re-elevating a demoted admin must go through
 * `setUserRoleTrusted` via the admin path.
 *
 * Caller contract: the HTTP route that invokes this MUST have
 * already authenticated the caller as an admin via
 * `requireRoleForApi("admin", { skipConvexAdminCheck: true })`. The
 * precondition check here is the role-write precondition, NOT an
 * authentication step.
 */
export const bootstrapAdminRoleOnce = internalMutation({
  args: {
    userId: v.string(),
    actorId: v.optional(v.string()),
    // Greptile P1 #7 (PR #904): the HTTP route resolves the caller's
    // primary email from the Clerk Backend API and passes it in. The
    // mutation stores it on the row so the subsequent Clerk webhook
    // `syncUser` (which looks up by `by_email`) finds and patches the
    // row instead of inserting a duplicate.
    //
    // Greptile P1 #10 (PR #904): the email is REQUIRED (non-empty).
    // An empty-string fallback would leave the bootstrap row with
    // `email=""`, and the later `syncUser` (looking up by email)
    // would miss it and insert a duplicate row. The HTTP route must
    // resolve the email from Clerk first; if it can't, it surfaces
    // a 502 to the caller instead of attempting bootstrap with
    // an empty email.
    email: v.string(),
  },
  handler: async (ctx, args) => {
    if (!args.email || args.email.trim() === "") {
      throw new Error(
        "Refusing bootstrap: email is required to prevent a later syncUser from inserting a duplicate row. Resolve the caller's primary email from Clerk before retrying.",
      );
    }

    const byUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    if (byUserId) {
      throw new Error(
        `Refusing bootstrap: a users row already exists for userId=${args.userId}. Re-elevation must go through the admin path (setUserRoleTrusted).`,
      );
    }
    const byClerkId = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.userId))
      .first();
    if (byClerkId) {
      throw new Error(
        `Refusing bootstrap: a users row already exists for clerkId=${args.userId}. Re-elevation must go through the admin path (setUserRoleTrusted).`,
      );
    }
    if (await hasClerkDeletionReceipt(ctx, args.userId)) {
      throw new Error(
        "Refusing bootstrap: a Clerk deletion receipt already exists for this account.",
      );
    }
    const emailRows = await ctx.db
      .query("users")
      .withIndex("by_email", (q) =>
        q.eq("email", args.email.trim().toLowerCase())
      )
      .collect();
    if (emailRows.some((row) => !isActiveUserDoc(row))) {
      throw new Error(
        "Refusing bootstrap: email belongs to a deleted or revoked account.",
      );
    }

    const id = await ctx.db.insert("users", {
      userId: args.userId,
      email: args.email.trim().toLowerCase(),
      clerkId: args.userId,
      role: "admin",
    } as Partial<Doc<"users">> as any);

    await writeAuditLog(ctx, {
      actorId: args.actorId ?? "system",
      actorRole: "system",
      action: "bootstrap_admin_role",
      targetType: "user",
      targetId: args.userId,
      details: "First-time admin bootstrap via HTTP route",
      metadata: { newRole: "admin", email: args.email },
    });

    const inserted = await ctx.db.get(id);
    if (!inserted) throw new Error("Failed to bootstrap admin role");
    return inserted;
  },
});

export const createUserFromClerk = internalMutation({
  args: {
    userId: v.string(),
    email: v.string(),
    clerkId: v.string(),
    role: v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor")),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (
      (await hasClerkDeletionReceipt(ctx, args.userId)) ||
      (await hasClerkDeletionReceipt(ctx, args.clerkId))
    ) {
      throw new Error("Cannot create/update user after Clerk deletion receipt");
    }
    const existingByUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (existingByUserId) {
      if (!isActiveUserDoc(existingByUserId)) {
        throw new Error("Cannot update deleted or revoked user");
      }
      await ctx.db.patch(existingByUserId._id, {
        email: args.email,
        clerkId: args.clerkId,
        role: args.role,
        firstName: args.firstName ?? existingByUserId.firstName,
        lastName: args.lastName ?? existingByUserId.lastName,
      });
      return await ctx.db.get(existingByUserId._id);
    }

    const id = await ctx.db.insert("users", {
      userId: args.userId,
      email: args.email,
      clerkId: args.clerkId,
      role: args.role,
      firstName: args.firstName,
      lastName: args.lastName,
    });

    const inserted = await ctx.db.get(id);
    if (!inserted) throw new Error("Failed to create user");
    return inserted;
  },
});

/** Synchronizes mutable Clerk profile fields across every linked user row. */
export const syncClerkProfile = internalMutation({
  args: {
    clerkUserId: v.string(),
    email: v.string(),
    firstName: v.union(v.string(), v.null()),
    lastName: v.union(v.string(), v.null()),
  },
  returns: v.object({ updatedCount: v.number() }),
  handler: async (ctx, args) => {
    const normalizedEmail = args.email.trim().toLowerCase();
    const [byUserId, byClerkId, byCurrentEmail] = await Promise.all([
      ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", args.clerkUserId))
        .collect(),
      ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", args.clerkUserId))
        .collect(),
      ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", normalizedEmail))
        .collect(),
    ]);

    // ID-linked rows reveal the previous email when Clerk has just changed it.
    // Include every row on those emails so split onboarding records stay aligned.
    const previousEmails = new Set(
      [...byUserId, ...byClerkId].map((user) => user.email.trim().toLowerCase())
    );
    previousEmails.delete(normalizedEmail);
    const byPreviousEmail = await Promise.all(
      [...previousEmails].map((email) =>
        ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", email)).collect()
      )
    );

    const users = new Map(
      [...byUserId, ...byClerkId, ...byCurrentEmail, ...byPreviousEmail.flat()]
        // Do not rewrite profile fields on deleted/revoked rows.
        .filter((user) => isActiveUserDoc(user))
        .map((user) => [user._id, user])
    );

    await Promise.all(
      [...users.values()].map((user) =>
        ctx.db.patch(user._id, {
          email: normalizedEmail,
          firstName: args.firstName?.trim() || undefined,
          lastName: args.lastName?.trim() || undefined,
        })
      )
    );

    return { updatedCount: users.size };
  },
});

export const getAllUsersForMigration = query({
  handler: async (ctx) => {
    return await ctx.db.query("users").collect();
  },
});

// Sets clerkId field only - preserves userId for apps/platform
export const setUserClerkId = internalMutation({
  args: {
    userId: v.string(),
    clerkId: v.string(),
    actorId: v.optional(v.string()),
    actorRole: v.optional(v.union(v.literal("admin"), v.literal("support"), v.literal("instructor"), v.literal("student"), v.literal("system"))),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!user) {
      throw new Error(`User with userId ${args.userId} not found`);
    }

    const previousClerkId = user.clerkId;
    await ctx.db.patch(user._id, {
      clerkId: args.clerkId,
    });

    await writeAuditLog(ctx, {
      actorId: args.actorId ?? "system",
      actorRole: args.actorRole ?? "system",
      action: "set_user_clerk_id",
      targetType: "user",
      targetId: args.userId,
      details: `clerkId changed from ${previousClerkId} to ${args.clerkId}`,
      metadata: { previousClerkId, newClerkId: args.clerkId },
    });

    return await ctx.db.get(user._id);
  },
});

/**
 * Resolves the recipient for a refund receipt without requiring the caller to
 * be an admin and without assuming the order is attached to a Clerk user id:
 * `userId` → `clerkId` → the guest `email:<address>` placeholder.
 */
export const getRefundRecipient = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const byUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();
    const user =
      byUserId ??
      (await ctx.db
        .query("users")
        .withIndex("by_clerkId", (q) => q.eq("clerkId", args.userId))
        .first());

    if (user?.email) {
      return { email: user.email, firstName: user.firstName ?? null };
    }

    if (args.userId.startsWith("email:")) {
      const email = args.userId.slice("email:".length).trim();
      if (email.includes("@")) {
        return { email, firstName: null };
      }
    }

    return null;
  },
});

export const getUserByClerkId = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    // Active-only lookup used by Drive/server auth gates. Returns null for
    // deleted, hard-deleted, or auth-revoked accounts (fail closed).
    return await getActiveUserForSubject(ctx, args.userId);
  },
});

/** Public self-lookup: returns the authenticated user's own record. */
export const getCurrentUserPublic = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const authUser = await ctx.auth.getUserIdentity();
    if (!authUser || authUser.subject !== args.userId) {
      return null;
    }
    // Primary lookup by userId (Clerk ID from apps/platform), then fallback to
    // the huckleberry-drive Clerk ID. Active-only: deleted/revoked rows return null.
    return await getActiveUserForSubject(ctx, args.userId);
  },
});

export const getUserByClerkIdPublic = query({
  args: { userId: v.string(), sessionId: v.id("sessions") },
  handler: async (ctx, args) => {
    const authUser = await ctx.auth.getUserIdentity();
    if (!authUser) {
      return null;
    }
    // Self-lookup is handled by getCurrentUserPublic. This query is used by
    // instructor-facing session routes to retrieve a student's contact info.
    // Enforce that the caller is either an admin or the instructor assigned to
    // the provided session, and that the requested user is the student for that
    // session.
    const callerByClerkId = await getActiveUserForSubject(
      ctx,
      authUser.subject
    );
    if (!callerByClerkId || (callerByClerkId.role !== "instructor" && callerByClerkId.role !== "admin")) {
      return null;
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) return null;

    if (callerByClerkId.role === "instructor") {
      const instructor = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", callerByClerkId.userId))
        .first();
      const instructorByClerkId = instructor ?? await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", callerByClerkId.clerkId ?? ""))
        .first();
      if (!instructorByClerkId || instructorByClerkId._id !== session.instructorId) {
        return null;
      }
    }

    if (session.studentId !== args.userId) {
      return null;
    }

    // For split-ID students the session studentId may be the Clerk subject
    // (huckleberry-drive clerkId) while the canonical userId differs.
    // Active-only: deleted/revoked target returns null.
    const userByClerkId = await getActiveUserForSubject(ctx, args.userId);
    if (!userByClerkId) return null;
    // Return only the contact fields needed by session notification routes.
    return {
      email: userByClerkId.email,
      firstName: userByClerkId.firstName,
      lastName: userByClerkId.lastName,
      timeZone: userByClerkId.timeZone,
    };
  },
});

export const getUserByClerkIdServer = action({
  args: { userId: v.string() },
  handler: async (ctx, args): Promise<any> => {
    return await ctx.runQuery(internal.users.getUserByClerkId as any, {
      userId: args.userId,
    });
  },
});

export const getAllInstructors = query({
  args: {},
  handler: async (ctx) => {
    const allUsers = await ctx.db.query("users").collect();
    // Deleted instructors are kept in this list because it doubles as the
    // display-name source for files that still point at a retired account
    // (Admin → Files renders `instructorNameMap` from it). `isDeleted` lets
    // pickers exclude them without losing those names.
    return allUsers
      .filter((u) => u.role === "instructor")
      .map((u) => ({
        userId: u.userId,
        name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email || "",
        email: u.email ?? "",
        isDeleted: u.deletedAt !== undefined || u.hardDeletedAt !== undefined,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const getAdminStats = query({
  args: {},
  handler: async (ctx) => {
    const allUsers = await ctx.db.query("users").collect();
    const allUploads = await ctx.db.query("instructorUploads").collect();

    const instructors = allUsers.filter((u) => u.role === "instructor");

    let totalFiles = 0;
    let totalBytes = 0;
    let deletedFiles = 0;
    let deletedBytes = 0;

    for (const upload of allUploads) {
      totalFiles++;
      totalBytes += upload.size;
      if (upload.status === "deleted" || upload.status === "deleting") {
        deletedFiles++;
        deletedBytes += upload.size;
      }
    }

    const activeBytes = totalBytes - deletedBytes;

    return {
      totalInstructors: instructors.length,
      totalFiles,
      totalBytes,
      activeFiles: totalFiles - deletedFiles,
      activeBytes,
    };
  },
});

export const listActiveUsers = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    try {
      const identity = await ctx.auth.getUserIdentity();
      if (!identity) {
        return { page: [], isDone: true, continueCursor: "" };
      }

      const currentUser = await getUserForSubject(ctx, identity.subject);

      if (!currentUser || currentUser.role !== "admin") {
        return { page: [], isDone: true, continueCursor: "" };
      }

      const page = await ctx.db
        .query("users")
        .withIndex("by_deletedAt", (q) => q.eq("deletedAt", undefined))
        .filter((q) => q.eq(q.field("hardDeletedAt"), undefined))
        .order("desc")
        .paginate(args.paginationOpts);

      const activeUsers = page.page.map((u) => ({
        _id: u._id,
        userId: u.userId,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        role: u.role,
        timeZone: u.timeZone,
        clerkId: u.clerkId,
        createdAt: u._creationTime,
      }));

      return { ...page, page: activeUsers };
    } catch (e) {
      console.error("listActiveUsers error:", e);
      return { page: [], isDone: true, continueCursor: "" };
    }
  },
});

export const listDeletedUsers = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, args) => {
    try {
      const identity = await ctx.auth.getUserIdentity();
      if (!identity) {
        return { page: [], isDone: true, continueCursor: "" };
      }

      const currentUser = await getUserForSubject(ctx, identity.subject);

      if (!currentUser || currentUser.role !== "admin") {
        return { page: [], isDone: true, continueCursor: "" };
      }

      const page = await ctx.db
        .query("users")
        .withIndex("by_deletedAt", (q) => q.gt("deletedAt", 0))
        .filter((q) => q.eq(q.field("hardDeletedAt"), undefined))
        .order("desc")
        .paginate(args.paginationOpts);

      const deletedUsers = page.page.map((u) => ({
        _id: u._id,
        userId: u.userId,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        role: u.role,
        deletedAt: u.deletedAt,
        deletedBy: u.deletedBy,
        clerkId: u.clerkId,
        createdAt: u._creationTime,
      }));

      return { ...page, page: deletedUsers };
    } catch (e) {
      console.error("listDeletedUsers error:", e);
      return { page: [], isDone: true, continueCursor: "" };
    }
  },
});

export const getUserWithFiles = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser.role !== "admin") {
      throw new Error("Admin access required");
    }

    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!user) return null;

    const userUploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.userId))
      .collect();

    let totalFiles = 0;
    let totalBytes = 0;
    let activeFiles = 0;
    let activeBytes = 0;

    for (const upload of userUploads) {
      totalFiles++;
      totalBytes += upload.size;
      if (upload.status !== "deleted" && upload.status !== "deleting") {
        activeFiles++;
        activeBytes += upload.size;
      }
    }

    return {
      user: {
        _id: user._id,
        userId: user.userId,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        deletedAt: user.deletedAt,
        hardDeletedAt: user.hardDeletedAt,
        clerkId: user.clerkId,
        createdAt: user._creationTime,
      },
      files: {
        total: totalFiles,
        active: activeFiles,
        totalBytes,
        activeBytes,
      },
    };
  },
});

export const updateUserRole = mutation({
  args: {
    userId: v.string(),
    role: v.union(v.literal("student"), v.literal("instructor"), v.literal("admin"), v.literal("video_editor")),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser.role !== "admin") {
      throw new Error("Admin access required");
    }

    if (args.userId === identity.subject) {
      throw new Error("Cannot change your own role");
    }

    const targetUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!targetUser) {
      throw new Error("User not found");
    }

    // A linked account signs in with the secondary Clerk id (`clerkId`),
    // while the Users page sends the canonical `userId`. The subject check
    // above misses that pair, so compare the resolved documents as well —
    // otherwise an admin can demote their own linked account.
    if (targetUser._id === currentUser._id) {
      throw new Error("Cannot change your own role");
    }

    if (targetUser.hardDeletedAt) {
      throw new Error("Cannot update role of hard-deleted user");
    }

    await ctx.db.patch(targetUser._id, {
      role: args.role,
    });

    // Greptile P1 #1 + P1 #8 + P1 #9 (PR #904): if linked `users` rows
    // exist for the same Clerk user, patch EACH one (not just the
    // first) so a demoted admin cannot keep admin access through any
    // of them. Use `args.userId` for the `by_clerkId` lookup — NOT
    // `targetUser.clerkId`. The linked-row concept is keyed by Clerk
    // user ID, and in normal operation `userId === clerkId === subject`,
    // so `args.userId` is the Clerk user ID of the target. Using the
    // target row's stored `clerkId` instead could patch a different
    // Clerk account entirely if the stored value is stale or wrong.
    // Linked rows are an edge case (`onboardingAlias` splits, support
    // overlays); in normal operation there are no extra rows beyond
    // the target itself (filtered by `row._id !== targetUser._id`).
    const linkedRows = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.userId))
      .collect();
    for (const row of linkedRows) {
      if (row._id !== targetUser._id) {
        await ctx.db.patch(row._id, { role: args.role });
      }
    }

    return await ctx.db.get(targetUser._id);
  },
});

export const softDeleteUser = mutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser.role !== "admin") {
      throw new Error("Admin access required");
    }

    // The caller may be signed in through the secondary Clerk app, so
    // `identity.subject` (the linked `clerkId`) is not the id the Users
    // page sends — that is the canonical `userId`.
    if (args.userId === identity.subject || args.userId === currentUser.userId) {
      throw new Error("Cannot delete your own account");
    }

    const targetUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!targetUser) {
      throw new Error("User not found");
    }

    if (targetUser.deletedAt && !targetUser.hardDeletedAt) {
      throw new Error("User is already soft-deleted");
    }

    if (targetUser.hardDeletedAt) {
      throw new Error("Cannot soft-delete a hard-deleted user");
    }

    const now = Date.now();
    await ctx.db.patch(targetUser._id, {
      deletedAt: now,
      deletedBy: identity.subject,
      authRevokedAt: targetUser.authRevokedAt ?? now,
      deletionSource: targetUser.deletionSource ?? "admin_soft_delete",
    });

    const invitationResult = await cancelPendingInvitationsForEmails(
      ctx,
      [targetUser.email],
      "admin_soft_delete",
      now
    );
    const deactivatedInstructors = await deactivateInstructorsForDeletedUser(ctx, {
      userIds: [targetUser.userId, targetUser.clerkId],
      emails: [targetUser.email],
      now,
      // Leave pre-existing inactive/deleted instructors untouched so
      // restoreUser only reactivates rows this soft-delete changed.
      preservePriorInactiveState: true,
    });
    const revokedShareLinks = await revokeHdShareLinksForUserIds(
      ctx,
      [targetUser.userId, targetUser.clerkId],
      now
    );

    return {
      success: true,
      userId: args.userId,
      cancelledHdInvitations: invitationResult.cancelledHdCount,
      cancelledStudentInvitations: invitationResult.cancelledStudentCount,
      deactivatedInstructors,
      revokedShareLinks,
    };
  },
});

export const hardDeleteUser = mutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser.role !== "admin") {
      throw new Error("Admin access required");
    }

    // The caller may be signed in through the secondary Clerk app, so
    // `identity.subject` (the linked `clerkId`) is not the id the Users
    // page sends — that is the canonical `userId`.
    if (args.userId === identity.subject || args.userId === currentUser.userId) {
      throw new Error("Cannot delete your own account");
    }

    const targetUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!targetUser) {
      throw new Error("User not found");
    }

    if (!targetUser.deletedAt) {
      throw new Error("Must soft-delete user before hard delete");
    }

    if (targetUser.hardDeletedAt) {
      throw new Error("User is already hard-deleted");
    }

    const now = Date.now();
    await ctx.db.patch(targetUser._id, {
      hardDeletedAt: now,
      authRevokedAt: targetUser.authRevokedAt ?? now,
      deletionSource: targetUser.deletionSource ?? "admin_hard_delete",
    });

    const invitationResult = await cancelPendingInvitationsForEmails(
      ctx,
      [targetUser.email],
      "admin_hard_delete",
      now
    );
    const deactivatedInstructors = await deactivateInstructorsForDeletedUser(ctx, {
      userIds: [targetUser.userId, targetUser.clerkId],
      emails: [targetUser.email],
      now,
    });
    const revokedShareLinks = await revokeHdShareLinksForUserIds(
      ctx,
      [targetUser.userId, targetUser.clerkId],
      now
    );

    const userUploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.userId))
      .collect();

    const filesToDelete = userUploads.filter(
      (u) => u.status !== "deleted" && u.status !== "deleting"
    );

    for (const upload of filesToDelete) {
      await ctx.scheduler.runAfter(0, internal.instructorUploads.deleteUploadFromStorage, {
        uploadId: upload.legacyId ?? upload._id,
        filename: upload.filename ?? undefined,
        s3Key: upload.s3Key ?? undefined,
        b2FileId: upload.b2FileId ?? undefined,
        b2UploadId: upload.b2UploadId ?? undefined,
      });
    }

    // The per-user workspaceAliases table is keyed by userId; rows
    // contain the (possibly nickname) the user picked for a
    // workspace. Without this pass a hard-deleted account would
    // leave participant-chosen names in the database indefinitely.
    const userAliases = await ctx.db
      .query("workspaceAliases")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
    for (const alias of userAliases) {
      await ctx.db.delete(alias._id);
    }

    return {
      success: true,
      userId: args.userId,
      filesQueued: filesToDelete.length,
      aliasesRemoved: userAliases.length,
      cancelledHdInvitations: invitationResult.cancelledHdCount,
      cancelledStudentInvitations: invitationResult.cancelledStudentCount,
      deactivatedInstructors,
      revokedShareLinks,
    };
  },
});

export const restoreUser = mutation({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const currentUser = await getUserForSubject(ctx, identity.subject);

    if (!currentUser || currentUser.role !== "admin") {
      throw new Error("Admin access required");
    }

    const targetUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .first();

    if (!targetUser) {
      throw new Error("User not found");
    }

    if (!targetUser.deletedAt) {
      throw new Error("User is not deleted");
    }

    if (targetUser.hardDeletedAt) {
      throw new Error("Cannot restore a hard-deleted user");
    }

    if (
      targetUser.deletedFromClerkAt !== undefined ||
      (await hasClerkDeletionReceipt(ctx, targetUser.userId)) ||
      (targetUser.clerkId &&
        (await hasClerkDeletionReceipt(ctx, targetUser.clerkId)))
    ) {
      throw new Error("Cannot restore a user deleted from Clerk");
    }

    const previousDeletedAt = targetUser.deletedAt;
    await ctx.db.patch(targetUser._id, {
      deletedAt: undefined,
      deletedBy: undefined,
      authRevokedAt: undefined,
      deletionSource: undefined,
    });

    // Reactivate only instructor rows that THIS soft-delete deactivated
    // (same timestamp stamp). Instructors manually inactive/deleted before
    // the user soft-delete stay untouched.
    const linkedInstructors = new Map<string, Doc<"instructors">>();
    for (const id of [targetUser.userId, targetUser.clerkId]) {
      if (!id) continue;
      const rows = await ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", id))
        .collect();
      for (const row of rows) linkedInstructors.set(row._id, row);
    }
    const email = targetUser.email.trim().toLowerCase();
    if (email) {
      const rows = await ctx.db
        .query("instructors")
        .withIndex("by_email", (q) => q.eq("email", email))
        .collect();
      for (const row of rows) linkedInstructors.set(row._id, row);
    }
    let reactivatedInstructors = 0;
    for (const instructor of linkedInstructors.values()) {
      if (instructor.deletedAt !== previousDeletedAt) continue;
      await ctx.db.patch(instructor._id, {
        deletedAt: undefined,
        isActive: true,
      });
      reactivatedInstructors++;
    }

    return {
      success: true,
      userId: args.userId,
      reactivatedInstructors,
    };
  },
});
