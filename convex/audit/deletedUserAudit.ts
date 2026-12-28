import { internalQuery } from "../_generated/server";
import { v } from "convex/values";

const DEFAULT_SCAN_LIMIT = 5000;
const MAX_SCAN_LIMIT = 10000;

type ScanTruncated = {
  users: boolean;
  instructors: boolean;
  workspaces: boolean;
  hdInvitations: boolean;
  studentInvitations: boolean;
  clerkDeletionReceipts: boolean;
};

export type DeletedUserAuditTruncated = {
  users: boolean;
  instructors: boolean;
  workspaces: boolean;
  hdInvitations: boolean;
  studentInvitations: boolean;
  clerkDeletionReceipts: boolean;
};

export type DeletedUserAuditCounts = {
  usersScanned: number;
  deletedUsers: number;
  softDeletedUsers: number;
  hardDeletedUsers: number;
  authRevokedUsers: number;
  deletedAdmins: number;
  deletedInstructorRoleUsers: number;
  activeInstructorsLinkedToDeletedUsers: number;
  pendingHdInvitationsForDeletedUsers: number;
  pendingStudentInvitationsForDeletedUsers: number;
  workspacesOwnedByDeletedUsers: number;
  workspacesWithDeletedInstructor: number;
  completedClerkDeletionReceipts: number;
  needsReconciliationClerkDeletionReceipts: number;
  failedClerkDeletionReceipts: number;
  pendingClerkRevocationReceipts: number;
};

export type DeletedUserAuditResult = {
  generatedAt: number;
  scanLimit: number;
  readOnly: true;
  aggregateOnly: true;
  truncated: DeletedUserAuditTruncated;
  counts: DeletedUserAuditCounts;
};

/**
 * Read-only aggregate dry-run audit for deleted users.
 *
 * SECURITY / PRIVACY:
 *   - `internalQuery` only (not publicly callable).
 *   - Returns aggregate counts + truncation flags ONLY. Never returns rows,
 *     emails, Clerk ids, names, or any other identifiers.
 *   - Bounded scan (`limit`, default 5000 / max 10000) with explicit
 *     truncation flags when a table exceeds the scan budget.
 */
export const auditDeletedUsers = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<DeletedUserAuditResult> => {
    const requested =
      typeof args.limit === "number" && Number.isFinite(args.limit)
        ? Math.floor(args.limit)
        : DEFAULT_SCAN_LIMIT;
    const limit = Math.max(1, Math.min(requested, MAX_SCAN_LIMIT));

    const [
      usersRaw,
      instructorsRaw,
      workspacesRaw,
      hdPendingRaw,
      studentPendingRaw,
      receiptsRaw,
    ] = await Promise.all([
      ctx.db.query("users").take(limit + 1),
      ctx.db.query("instructors").take(limit + 1),
      ctx.db.query("workspaces").take(limit + 1),
      ctx.db
        .query("hdInvitations")
        .withIndex("by_status", (q) => q.eq("status", "pending"))
        .take(limit + 1),
      ctx.db
        .query("studentInvitations")
        .withIndex("by_status", (q) => q.eq("status", "pending"))
        .take(limit + 1),
      ctx.db.query("clerkDeletionReceipts").take(limit + 1),
    ]);

    const truncated: ScanTruncated = {
      users: usersRaw.length > limit,
      instructors: instructorsRaw.length > limit,
      workspaces: workspacesRaw.length > limit,
      hdInvitations: hdPendingRaw.length > limit,
      studentInvitations: studentPendingRaw.length > limit,
      clerkDeletionReceipts: receiptsRaw.length > limit,
    };
    const users = usersRaw.slice(0, limit);
    const instructors = instructorsRaw.slice(0, limit);
    const workspaces = workspacesRaw.slice(0, limit);
    const hdPending = hdPendingRaw.slice(0, limit);
    const studentPending = studentPendingRaw.slice(0, limit);
    const receipts = receiptsRaw.slice(0, limit);

    const deletedUserIds = new Set<string>();
    const deletedEmails = new Set<string>();
    const deletedInstructorIds = new Set<string>();
    let softDeletedUsers = 0;
    let hardDeletedUsers = 0;
    let deletedAdmins = 0;
    let deletedInstructorRoleUsers = 0;
    let deletedUsersCount = 0;

    for (const user of users) {
      const isDeleted =
        user.deletedAt !== undefined ||
        user.hardDeletedAt !== undefined ||
        user.authRevokedAt !== undefined;
      if (user.deletedAt !== undefined) softDeletedUsers++;
      if (user.hardDeletedAt !== undefined) hardDeletedUsers++;
      if (isDeleted) deletedUsersCount++;
      if (!isDeleted) continue;
      deletedUserIds.add(user.userId);
      deletedUserIds.add(user.clerkId);
      const email = user.email.trim().toLowerCase();
      if (email) deletedEmails.add(email);
      if (user.role === "admin") deletedAdmins++;
      if (user.role === "instructor") deletedInstructorRoleUsers++;
    }

    const instructorById = new Map(
      instructors.map((instructor) => [instructor._id, instructor])
    );
    let activeInstructorsLinkedToDeletedUser = 0;
    for (const instructor of instructors) {
      if (instructor.deletedAt !== undefined) {
        deletedInstructorIds.add(instructor._id);
      }
      const active =
        instructor.deletedAt === undefined && instructor.isActive !== false;
      if (!active) continue;
      const email = (instructor.email ?? "").trim().toLowerCase();
      if (
        (instructor.userId && deletedUserIds.has(instructor.userId)) ||
        (email && deletedEmails.has(email))
      ) {
        activeInstructorsLinkedToDeletedUser++;
      }
    }

    let pendingHdInvitationsForDeletedUsers = 0;
    for (const invitation of hdPending) {
      if (deletedEmails.has(invitation.email.trim().toLowerCase())) {
        pendingHdInvitationsForDeletedUsers++;
      }
    }
    let pendingStudentInvitationsForDeletedUsers = 0;
    for (const invitation of studentPending) {
      if (deletedEmails.has(invitation.email.trim().toLowerCase())) {
        pendingStudentInvitationsForDeletedUsers++;
      }
    }

    let workspacesOwnedByDeletedUsers = 0;
    let workspacesWithDeletedInstructor = 0;
    for (const workspace of workspaces) {
      if (deletedUserIds.has(workspace.ownerId)) {
        workspacesOwnedByDeletedUsers++;
      }
      if (workspace.instructorId) {
        const instructor = instructorById.get(workspace.instructorId);
        const instructorEmail = (instructor?.email ?? "").trim().toLowerCase();
        if (
          deletedInstructorIds.has(workspace.instructorId) ||
          instructor?.deletedAt !== undefined ||
          (instructor?.userId && deletedUserIds.has(instructor.userId)) ||
          (instructorEmail && deletedEmails.has(instructorEmail))
        ) {
          workspacesWithDeletedInstructor++;
        }
      }
    }

    let completedClerkDeletionReceipts = 0;
    let needsReconciliationClerkDeletionReceipts = 0;
    let failedClerkDeletionReceipts = 0;
    let pendingClerkRevocationReceipts = 0;
    for (const receipt of receipts) {
      if (receipt.status === "completed") completedClerkDeletionReceipts++;
      if (receipt.status === "needs_operator_reconciliation") {
        needsReconciliationClerkDeletionReceipts++;
      }
      if (receipt.status === "failed") failedClerkDeletionReceipts++;
      if (
        receipt.status === "completed" &&
        receipt.clerkRevocationStatus !== "completed"
      ) {
        pendingClerkRevocationReceipts++;
      }
    }

    return {
      generatedAt: Date.now(),
      scanLimit: limit,
      readOnly: true,
      aggregateOnly: true,
      truncated,
      counts: {
        usersScanned: users.length,
        deletedUsers: deletedUsersCount,
        softDeletedUsers,
        hardDeletedUsers,
        authRevokedUsers: users.filter((u) => u.authRevokedAt !== undefined).length,
        deletedAdmins,
        deletedInstructorRoleUsers,
        activeInstructorsLinkedToDeletedUsers: activeInstructorsLinkedToDeletedUser,
        pendingHdInvitationsForDeletedUsers,
        pendingStudentInvitationsForDeletedUsers,
        workspacesOwnedByDeletedUsers,
        workspacesWithDeletedInstructor,
        completedClerkDeletionReceipts,
        needsReconciliationClerkDeletionReceipts,
        failedClerkDeletionReceipts,
        pendingClerkRevocationReceipts,
      },
    };
  },
});
