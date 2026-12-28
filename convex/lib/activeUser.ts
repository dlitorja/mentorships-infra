import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

type DbCtx = QueryCtx | MutationCtx;

export type ActiveUserFields = Pick<
  Doc<"users">,
  "deletedAt" | "hardDeletedAt" | "authRevokedAt"
>;

/**
 * Fail-closed definition of an active user document.
 *
 * A user is inactive when ANY deletion/revocation marker is present:
 *   - `deletedAt` (admin soft-delete or Clerk `user.deleted`)
 *   - `hardDeletedAt` (admin hard-delete)
 *   - `authRevokedAt` (central authorization revocation marker)
 *
 * Missing/nil documents are not active.
 */
export function isActiveUserDoc(
  user: ActiveUserFields | null | undefined
): boolean {
  if (!user) return false;
  return (
    user.deletedAt === undefined &&
    user.hardDeletedAt === undefined &&
    user.authRevokedAt === undefined
  );
}

async function getCandidateUserRows(
  ctx: DbCtx,
  subject: string
): Promise<Doc<"users">[]> {
  if (!subject) return [];
  const [byUserId, byClerkId] = await Promise.all([
    ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .collect(),
    ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", subject))
      .collect(),
  ]);
  const byId = new Map<string, Doc<"users">>();
  for (const row of [...byUserId, ...byClerkId]) {
    byId.set(row._id, row);
  }
  return [...byId.values()].sort((a, b) => {
    if (a.userId === subject && b.userId !== subject) return -1;
    if (b.userId === subject && a.userId !== subject) return 1;
    return a._creationTime - b._creationTime;
  });
}

/**
 * Returns active rows linked to a subject. Fail-closed: if ANY linked row
 * for the subject carries a deletion/revocation marker, returns an empty
 * list so a stale split row cannot keep access alive.
 */
export type UserSubjectStatus = "active" | "deleted" | "missing";

async function hasDeletionReceiptForIdentities(
  ctx: DbCtx,
  identities: string[]
): Promise<boolean> {
  const unique = [...new Set(identities.filter(Boolean))];
  if (unique.length === 0) return false;
  const receipts = await Promise.all(
    unique.map((id) =>
      ctx.db
        .query("clerkDeletionReceipts")
        .withIndex("by_key", (q) => q.eq("key", `clerk-user-deleted:${id}`))
        .first()
    )
  );
  return receipts.some((receipt) => receipt !== null);
}

export async function getUserSubjectStatus(
  ctx: DbCtx,
  subject: string
): Promise<UserSubjectStatus> {
  const rows = await getCandidateUserRows(ctx, subject);
  const identities = [
    subject,
    ...rows.flatMap((row) => [row.userId, row.clerkId]),
  ];
  if (await hasDeletionReceiptForIdentities(ctx, identities)) {
    return "deleted";
  }
  if (rows.length === 0) return "missing";
  return rows.some((row) => !isActiveUserDoc(row)) ? "deleted" : "active";
}

export async function getActiveUserRowsForSubject(
  ctx: DbCtx,
  subject: string
): Promise<Doc<"users">[]> {
  const rows = await getCandidateUserRows(ctx, subject);
  if (rows.length === 0) return [];
  const identities = [
    subject,
    ...rows.flatMap((row) => [row.userId, row.clerkId]),
  ];
  if (await hasDeletionReceiptForIdentities(ctx, identities)) return [];
  if (rows.some((row) => !isActiveUserDoc(row))) return [];
  return rows;
}

/**
 * Resolve the single active user record for an auth subject, preferring
 * `by_userId` (primary platform identity) then falling back to `by_clerkId`
 * (secondary linked app identity). Returns null for unknown, deleted,
 * hard-deleted, or revoked accounts.
 */
export async function getActiveUserForSubject(
  ctx: DbCtx,
  subject: string
): Promise<Doc<"users"> | null> {
  const rows = await getActiveUserRowsForSubject(ctx, subject);
  if (rows.length === 0) return null;
  return rows.find((row) => row.userId === subject) ?? rows[0];
}

export async function requireActiveUserForSubject(
  ctx: DbCtx,
  subject: string
): Promise<Doc<"users">> {
  const user = await getActiveUserForSubject(ctx, subject);
  if (!user) {
    throw new Error("Unauthorized: active user required");
  }
  return user;
}

/**
 * Fail-closed helper for participant surfaces: returns true when the subject
 * has no active user row (missing OR any linked row deleted/hard-deleted/
 * auth-revoked). Once a deletion marker exists, or no active row exists,
 * access is always denied.
 */
export async function isUserSubjectRevoked(
  ctx: DbCtx,
  subject: string
): Promise<boolean> {
  const status = await getUserSubjectStatus(ctx, subject);
  return status !== "active";
}

/**
 * True when a Clerk deletion receipt already exists for this Clerk user id.
 * Used by create/sync paths to prevent out-of-order resurrection.
 */
export async function hasClerkDeletionReceipt(
  ctx: DbCtx,
  clerkUserId: string
): Promise<boolean> {
  if (!clerkUserId) return false;
  const receipt = await ctx.db
    .query("clerkDeletionReceipts")
    .withIndex("by_key", (q) =>
      q.eq("key", `clerk-user-deleted:${clerkUserId}`)
    )
    .first();
  return receipt !== null;
}
