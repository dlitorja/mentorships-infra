import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type DbCtx = MutationCtx;

export function normalizeDeletionEmail(email: string | undefined | null): string {
  return (email ?? "").trim().toLowerCase();
}

export async function cancelPendingInvitationsForEmails(
  ctx: DbCtx,
  emails: string[],
  reason: string,
  now: number = Date.now()
): Promise<{
  cancelledHdCount: number;
  cancelledStudentCount: number;
  clerkInvitationIds: string[];
  normalizedEmails: string[];
}> {
  const normalizedEmails = [
    ...new Set(emails.map((email) => normalizeDeletionEmail(email)).filter(Boolean)),
  ];
  let cancelledHdCount = 0;
  let cancelledStudentCount = 0;
  const clerkInvitationIds = new Set<string>();

  for (const email of normalizedEmails) {
    const hdRows = await ctx.db
      .query("hdInvitations")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const inv of hdRows) {
      if (inv.status !== "pending") continue;
      if (inv.clerkInvitationId) clerkInvitationIds.add(inv.clerkInvitationId);
      await ctx.db.patch(inv._id, {
        status: "cancelled",
        updatedAt: now,
        revokedAt: inv.revokedAt ?? now,
        revokeReason: inv.revokeReason ?? reason,
      });
      cancelledHdCount++;
    }

    const studentRows = await ctx.db
      .query("studentInvitations")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const inv of studentRows) {
      if (inv.status !== "pending") continue;
      if (inv.clerkInvitationId) clerkInvitationIds.add(inv.clerkInvitationId);
      await ctx.db.patch(inv._id, {
        status: "cancelled",
        revokedAt: inv.revokedAt ?? now,
        revokeReason: inv.revokeReason ?? reason,
      });
      cancelledStudentCount++;
    }
  }

  return {
    cancelledHdCount,
    cancelledStudentCount,
    clerkInvitationIds: [...clerkInvitationIds],
    normalizedEmails,
  };
}

export async function deactivateInstructorsForDeletedUser(
  ctx: DbCtx,
  args: {
    userIds: string[];
    emails: string[];
    now?: number;
    /**
     * When true (admin soft-delete), leave already-inactive/deleted
     * instructor rows untouched so restoreUser can tell exactly which rows
     * this deletion changed and won't reactivate a pre-existing inactive
     * instructor.
     */
    preservePriorInactiveState?: boolean;
  }
): Promise<number> {
  const now = args.now ?? Date.now();
  const identities = [...new Set(args.userIds.filter(Boolean))];
  const emails = [
    ...new Set(args.emails.map((email) => normalizeDeletionEmail(email)).filter(Boolean)),
  ];

  const rowsById = new Map<string, Doc<"instructors">>();
  for (const id of identities) {
    const byUserId = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", id))
      .collect();
    for (const row of byUserId) rowsById.set(row._id, row);
  }
  for (const email of emails) {
    const byEmail = await ctx.db
      .query("instructors")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const row of byEmail) rowsById.set(row._id, row);
  }

  let count = 0;
  for (const row of rowsById.values()) {
    if (args.preservePriorInactiveState) {
      const wasActive =
        row.deletedAt === undefined && row.isActive !== false;
      if (!wasActive) continue;
      await ctx.db.patch(row._id, {
        deletedAt: now,
        isActive: false,
      });
      count++;
      continue;
    }
    const needsDeletedAt = row.deletedAt === undefined;
    const needsInactive = row.isActive !== false;
    if (!needsDeletedAt && !needsInactive) continue;
    await ctx.db.patch(row._id, {
      ...(needsDeletedAt ? { deletedAt: now } : {}),
      isActive: false,
    });
    count++;
  }
  return count;
}

export async function revokeHdShareLinksForUserIds(
  ctx: DbCtx,
  userIds: string[],
  now: number = Date.now()
): Promise<number> {
  let count = 0;
  for (const userId of [...new Set(userIds.filter(Boolean))]) {
    const links = await ctx.db
      .query("hdShareLinks")
      .withIndex("by_createdByUserId_createdAt", (q) =>
        q.eq("createdByUserId", userId)
      )
      .collect();
    for (const link of links) {
      if (link.revokedAt !== undefined) continue;
      await ctx.db.patch(link._id, { revokedAt: now });
      count++;
    }
  }
  return count;
}
