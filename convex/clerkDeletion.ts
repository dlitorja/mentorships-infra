import { mutation, internalMutation, internalAction } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { Doc, Id } from "./_generated/dataModel";
import { isAdminUser } from "./admin";
import { scheduleCronHeartbeat } from "./heartbeats";
import { writeAuditLog } from "./auditLog";
import {
  cancelPendingInvitationsForEmails,
  deactivateInstructorsForDeletedUser,
  revokeHdShareLinksForUserIds,
} from "./lib/deletionEffects";

const CLERK_DELETION_RECEIPT_PREFIX = "clerk-user-deleted:";

function clerkDeletionReceiptKey(clerkUserId: string): string {
  return `${CLERK_DELETION_RECEIPT_PREFIX}${clerkUserId}`;
}

const revocationTargetValidator = v.union(
  v.null(),
  v.object({
    clerkUserId: v.string(),
    emails: v.array(v.string()),
    invitationIds: v.array(v.string()),
  })
);

const applyClerkUserDeletedReturns = v.object({
  receiptId: v.id("clerkDeletionReceipts"),
  receiptKey: v.string(),
  status: v.union(
    v.literal("completed"),
    v.literal("needs_operator_reconciliation")
  ),
  noOp: v.boolean(),
  needsRevocation: v.boolean(),
  revocationTarget: revocationTargetValidator,
  linkedUserCount: v.number(),
  deactivatedInstructorCount: v.number(),
  cancelledHdInvitationCount: v.number(),
  cancelledStudentInvitationCount: v.number(),
  revokedShareLinks: v.optional(v.number()),
  attempts: v.number(),
  error: v.optional(v.string()),
});

const clerkRevocationResultReturns = v.object({
  ok: v.boolean(),
  clerkRevocationStatus: v.union(
    v.literal("pending"),
    v.literal("completed"),
    v.literal("failed"),
    v.null()
  ),
  revokedSessionCount: v.number(),
  revokedInvitationCount: v.number(),
  error: v.optional(v.string()),
});

async function collectLinkedUsers(
  ctx: MutationCtx | QueryCtx,
  clerkUserId: string
): Promise<Doc<"users">[]> {
  const [byUserId, byClerkId] = await Promise.all([
    ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", clerkUserId))
      .collect(),
    ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", clerkUserId))
      .collect(),
  ]);
  const byId = new Map<string, Doc<"users">>();
  for (const row of [...byUserId, ...byClerkId]) byId.set(row._id, row);
  return [...byId.values()];
}

async function collectRevocationInvitationIds(
  ctx: MutationCtx | QueryCtx,
  emails: string[]
): Promise<string[]> {
  const ids = new Set<string>();
  for (const email of emails) {
    const hdRows = await ctx.db
      .query("hdInvitations")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const inv of hdRows) {
      if (
        inv.clerkInvitationId &&
        (inv.status === "pending" ||
          (inv.status === "cancelled" &&
            inv.revokeReason === "clerk_user_deleted"))
      ) {
        ids.add(inv.clerkInvitationId);
      }
    }
    const studentRows = await ctx.db
      .query("studentInvitations")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect();
    for (const inv of studentRows) {
      if (
        inv.clerkInvitationId &&
        (inv.status === "pending" ||
          (inv.status === "cancelled" &&
            inv.revokeReason === "clerk_user_deleted"))
      ) {
        ids.add(inv.clerkInvitationId);
      }
    }
  }
  return [...ids];
}

export type RevocationTarget = {
  clerkUserId: string;
  emails: string[];
  invitationIds: string[];
};

export type ClerkDeletionApplyResult = {
  receiptId: Id<"clerkDeletionReceipts">;
  receiptKey: string;
  status: "completed" | "needs_operator_reconciliation";
  noOp: boolean;
  needsRevocation: boolean;
  revocationTarget: RevocationTarget | null;
  linkedUserCount: number;
  deactivatedInstructorCount: number;
  cancelledHdInvitationCount: number;
  cancelledStudentInvitationCount: number;
  revokedShareLinks?: number;
  attempts: number;
  error?: string;
};

export type ClerkDeletionRevocationResult = {
  ok: boolean;
  clerkRevocationStatus: "pending" | "completed" | "failed" | null;
  revokedSessionCount: number;
  revokedInvitationCount: number;
  error?: string;
};

/**
 * Idempotent Clerk `user.deleted` consumer (receipt-first).
 *
 * Receipt `key = clerk-user-deleted:<clerkUserId>` is inserted/checked before
 * any state change. A completed receipt short-circuits all side effects and
 * only bumps replay metadata; a completed receipt whose Clerk revocation is
 * still pending/failed returns the same target for a retry without redoing
 * local writes.
 *
 * Missing linked users/no email are recorded as
 * `needs_operator_reconciliation` — never a silent success.
 */
export const applyClerkUserDeleted = internalMutation({
  args: {
    clerkUserId: v.string(),
    eventId: v.optional(v.string()),
    occurredAt: v.optional(v.number()),
    source: v.optional(v.string()),
  },
  returns: applyClerkUserDeletedReturns,
  handler: async (ctx, args): Promise<ClerkDeletionApplyResult> => {
    const clerkUserId = args.clerkUserId.trim();
    if (!clerkUserId) {
      throw new Error("clerkUserId is required");
    }
    const key = clerkDeletionReceiptKey(clerkUserId);
    const now = Date.now();
    const existing = await ctx.db
      .query("clerkDeletionReceipts")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();

    const linkedUsers = await collectLinkedUsers(ctx, clerkUserId);
    const emails = [
      ...new Set(
        linkedUsers
          .map((u) => u.email.trim().toLowerCase())
          .filter(Boolean)
      ),
    ];

    const bumpReplay = async (
      receipt: Doc<"clerkDeletionReceipts">,
      extra: Partial<Doc<"clerkDeletionReceipts">> = {}
    ) => {
      await ctx.db.patch(receipt._id, {
        attempts: receipt.attempts + 1,
        updatedAt: now,
        ...(args.eventId !== undefined ? { eventId: args.eventId } : {}),
        ...(args.occurredAt !== undefined ? { occurredAt: args.occurredAt } : {}),
        ...extra,
      });
    };

    if (existing?.status === "completed") {
      const revocationDone = existing.clerkRevocationStatus === "completed";
      await bumpReplay(existing);
      const invitationIds = revocationDone
        ? []
        : await collectRevocationInvitationIds(ctx, emails);
      return {
        receiptId: existing._id,
        receiptKey: key,
        status: "completed" as const,
        noOp: true,
        needsRevocation: !revocationDone,
        revocationTarget: revocationDone
          ? null
          : ({ clerkUserId, emails, invitationIds } satisfies RevocationTarget),
        linkedUserCount: existing.linkedUserCount ?? 0,
        deactivatedInstructorCount: existing.deactivatedInstructorCount ?? 0,
        cancelledHdInvitationCount: existing.cancelledHdInvitationCount ?? 0,
        cancelledStudentInvitationCount:
          existing.cancelledStudentInvitationCount ?? 0,
        attempts: existing.attempts + 1,
        error: existing.error,
      };
    }

    // Receipt-first: persist/claim the deterministic receipt row BEFORE any
    // local side effects. The whole mutation is transactional, so a failure
    // rolls back both the receipt claim and effects; a concurrent/retried
    // delivery sees either the prior state or the completed receipt.
    const attempts = (existing?.attempts ?? 0) + 1;
    let receiptId: Id<"clerkDeletionReceipts">;
    if (existing) {
      await ctx.db.patch(existing._id, {
        status: "processing",
        attempts,
        updatedAt: now,
        ...(args.eventId !== undefined ? { eventId: args.eventId } : {}),
        ...(args.occurredAt !== undefined ? { occurredAt: args.occurredAt } : {}),
      });
      receiptId = existing._id;
    } else {
      receiptId = await ctx.db.insert("clerkDeletionReceipts", {
        key,
        clerkUserId,
        source: args.source ?? "clerk_webhook",
        ...(args.eventId !== undefined ? { eventId: args.eventId } : {}),
        ...(args.occurredAt !== undefined ? { occurredAt: args.occurredAt } : {}),
        status: "processing",
        attempts,
        linkedUserCount: 0,
        deactivatedInstructorCount: 0,
        cancelledHdInvitationCount: 0,
        cancelledStudentInvitationCount: 0,
        clerkRevocationStatus: "pending",
        createdAt: now,
        updatedAt: now,
      });
    }

    let linkedUserCount = 0;
    let deactivatedInstructorCount = 0;
    let cancelledHdInvitationCount = 0;
    let cancelledStudentInvitationCount = 0;
    const allIdentityIds = new Set<string>([clerkUserId]);

    if (linkedUsers.length > 0) {
      for (const user of linkedUsers) {
        allIdentityIds.add(user.userId);
        allIdentityIds.add(user.clerkId);
        await ctx.db.patch(user._id, {
          deletedAt: user.deletedAt ?? now,
          deletedBy: user.deletedBy ?? "system:clerk_user_deleted",
          authRevokedAt: user.authRevokedAt ?? now,
          deletedFromClerkAt: user.deletedFromClerkAt ?? now,
          deletionSource: user.deletionSource ?? "clerk_user_deleted",
        });
        linkedUserCount++;
      }
    }

    const identityIds = [...allIdentityIds].filter(Boolean);
    deactivatedInstructorCount = await deactivateInstructorsForDeletedUser(
      ctx,
      { userIds: identityIds, emails, now }
    );
    const inviteResult = await cancelPendingInvitationsForEmails(
      ctx,
      emails,
      "clerk_user_deleted",
      now
    );
    cancelledHdInvitationCount = inviteResult.cancelledHdCount;
    cancelledStudentInvitationCount = inviteResult.cancelledStudentCount;
    const revokedShareLinks = await revokeHdShareLinksForUserIds(
      ctx,
      identityIds,
      now
    );

    const needsReconciliation =
      linkedUserCount === 0 || emails.length === 0;
    const status: "completed" | "needs_operator_reconciliation" =
      needsReconciliation ? "needs_operator_reconciliation" : "completed";
    const error = !linkedUserCount
      ? "No linked user record found for Clerk user"
      : emails.length === 0
        ? "Linked user record has no email for invitation reconciliation"
        : undefined;

    const shouldWriteAudit =
      !existing ||
      existing.status !== status ||
      existing.error !== error ||
      existing.auditLogId === undefined;
    const auditLogId = shouldWriteAudit
      ? await writeAuditLog(ctx, {
          actorId: "system:clerk_user_deleted",
          actorRole: "system",
          action:
            status === "completed"
              ? "clerk_user_deleted"
              : "clerk_user_deleted_needs_reconciliation",
          targetType: "user",
          targetId: clerkUserId,
          details:
            status === "completed"
              ? "Processed Clerk user.deleted; revoked local account access"
              : "Clerk user.deleted recorded; operator reconciliation required",
          metadata: {
            receiptKey: key,
            eventId: args.eventId ?? null,
            occurredAt: args.occurredAt ?? null,
            source: args.source ?? "clerk_webhook",
            linkedUserCount,
            deactivatedInstructorCount,
            cancelledHdInvitationCount,
            cancelledStudentInvitationCount,
            revokedShareLinks,
            status,
          },
        })
      : existing?.auditLogId;

    const priorRevocationIds = await collectRevocationInvitationIds(
      ctx,
      emails
    );
    const invitationIds = [
      ...new Set([...inviteResult.clerkInvitationIds, ...priorRevocationIds]),
    ];
    const revocationTarget: RevocationTarget = {
      clerkUserId,
      emails,
      invitationIds,
    };
    const clerkRevocationStatus =
      existing?.clerkRevocationStatus === "completed"
        ? ("completed" as const)
        : ("pending" as const);
    await ctx.db.patch(receiptId, {
      status,
      attempts,
      error,
      processedAt: status === "completed" ? now : undefined,
      ...(auditLogId ? { auditLogId } : {}),
      linkedUserCount,
      deactivatedInstructorCount,
      cancelledHdInvitationCount,
      cancelledStudentInvitationCount,
      clerkRevocationStatus,
      updatedAt: now,
    });

    return {
      receiptId,
      receiptKey: key,
      status,
      noOp: false,
      needsRevocation: clerkRevocationStatus !== "completed",
      revocationTarget,
      linkedUserCount,
      deactivatedInstructorCount,
      cancelledHdInvitationCount,
      cancelledStudentInvitationCount,
      revokedShareLinks,
      attempts,
      error,
    };
  },
});

export const recordClerkUserDeletedRevocation = internalMutation({
  args: {
    clerkUserId: v.string(),
    success: v.boolean(),
    sessionsRevoked: v.optional(v.number()),
    invitationsRevoked: v.optional(v.number()),
    error: v.optional(v.string()),
  },
  returns: clerkRevocationResultReturns,
  handler: async (
    ctx,
    args
  ): Promise<ClerkDeletionRevocationResult> => {
    const key = clerkDeletionReceiptKey(args.clerkUserId.trim());
    const receipt = await ctx.db
      .query("clerkDeletionReceipts")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (!receipt) {
      throw new Error("Clerk deletion receipt not found");
    }
    // Terminal success is idempotent: replaying the same result must not
    // mutate counts/error or downgrade the receipt.
    if (receipt.clerkRevocationStatus === "completed") {
      return {
        ok: true,
        clerkRevocationStatus: "completed" as const,
        revokedSessionCount: receipt.revokedSessionCount ?? 0,
        revokedInvitationCount: receipt.revokedInvitationCount ?? 0,
        error:
          receipt.status === "needs_operator_reconciliation"
            ? receipt.error
            : undefined,
      };
    }
    const now = Date.now();
    const nextError = args.success
      ? receipt.status === "needs_operator_reconciliation"
        ? receipt.error
        : undefined
      : (args.error ?? "Clerk session/invitation revocation failed");
    const nextSessionCount = Math.max(
      receipt.revokedSessionCount ?? 0,
      Math.max(0, Math.floor(args.sessionsRevoked ?? 0))
    );
    const nextInvitationCount = Math.max(
      receipt.revokedInvitationCount ?? 0,
      Math.max(0, Math.floor(args.invitationsRevoked ?? 0))
    );
    const status: "completed" | "failed" = args.success
      ? "completed"
      : "failed";
    await ctx.db.patch(receipt._id, {
      clerkRevocationStatus: status,
      revokedSessionCount: nextSessionCount,
      revokedInvitationCount: nextInvitationCount,
      error: nextError,
      updatedAt: now,
    });
    return {
      ok: true,
      clerkRevocationStatus: status,
      revokedSessionCount: nextSessionCount,
      revokedInvitationCount: nextInvitationCount,
      error: nextError,
    };
  },
});

export const markClerkUserDeletionFailed = internalMutation({
  args: {
    clerkUserId: v.string(),
    error: v.string(),
  },
  returns: v.id("clerkDeletionReceipts"),
  handler: async (
    ctx,
    args
  ): Promise<Id<"clerkDeletionReceipts">> => {
    const clerkUserId = args.clerkUserId.trim();
    const key = clerkDeletionReceiptKey(clerkUserId);
    const now = Date.now();
    const receipt = await ctx.db
      .query("clerkDeletionReceipts")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (receipt) {
      await ctx.db.patch(receipt._id, {
        status: receipt.status === "completed" ? receipt.status : "failed",
        attempts: receipt.attempts + 1,
        error: args.error,
        updatedAt: now,
      });
      return receipt._id;
    }
    return await ctx.db.insert("clerkDeletionReceipts", {
      key,
      clerkUserId,
      status: "failed",
      attempts: 1,
      error: args.error,
      linkedUserCount: 0,
      deactivatedInstructorCount: 0,
      cancelledHdInvitationCount: 0,
      cancelledStudentInvitationCount: 0,
      clerkRevocationStatus: "failed",
      createdAt: now,
      updatedAt: now,
    });
  },
});

async function deleteClerkUser(clerkUserId: string): Promise<void> {
  const clerkSecretKey = process.env.CLERK_SECRET_KEY;
  if (!clerkSecretKey) {
    throw new Error("CLERK_SECRET_KEY is not set");
  }

  const response = await fetch(`https://api.clerk.com/v1/users/${clerkUserId}`, {
    method: "DELETE",
    headers: {
      "Authorization": `Bearer ${clerkSecretKey}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok && response.status !== 404) {
    const errorText = await response.text();
    throw new Error(`Clerk API error: ${response.status} ${errorText}`);
  }
}

/**
 * Queues a Clerk user for deletion (executed by the 5-min cron).
 *
 * ADMIN-ONLY: the caller must be an authenticated admin. Without this gate,
 * anyone with the public Convex URL could queue arbitrary accounts for
 * permanent deletion. The sole caller (admin instructor hard-delete route)
 * uses the authenticated Convex client, so `ctx.auth` is populated.
 */
export const addPendingClerkDeletion = mutation({
  args: {
    clerkUserId: v.string(),
    instructorId: v.id("instructors"),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || !(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Unauthorized: admin only");
    }

    const existing = await ctx.db
      .query("pendingClerkDeletions")
      .withIndex("by_clerkUserId", (q) => q.eq("clerkUserId", args.clerkUserId))
      .first();

    if (existing) {
      await ctx.db.patch(existing._id, {
        attempts: (existing.attempts ?? 0) + 1,
        lastError: args.error,
      });
      return existing._id;
    }

    return await ctx.db.insert("pendingClerkDeletions", {
      clerkUserId: args.clerkUserId,
      instructorId: args.instructorId,
      attempts: 1,
      lastError: args.error,
      createdAt: Date.now(),
    });
  },
});

export const claimPendingClerkDeletions = internalMutation({
  args: { limit: v.number(), lockTtlMs: v.number() },
  handler: async (ctx, args) => {
    const staleBefore = Date.now() - args.lockTtlMs;
    const all = await ctx.db.query("pendingClerkDeletions").collect();

    const pending = all.filter((p) => p.attempts === undefined || p.attempts < 3);
    const claimed = pending.slice(0, args.limit);

    return claimed.map((p) => ({
      clerkUserId: p.clerkUserId,
      instructorId: p.instructorId,
      attempts: p.attempts ?? 0,
    }));
  },
});

export const deletePendingClerkDeletion = internalMutation({
  args: { clerkUserId: v.string() },
  handler: async (ctx, args) => {
    const pending = await ctx.db
      .query("pendingClerkDeletions")
      .withIndex("by_clerkUserId", (q) => q.eq("clerkUserId", args.clerkUserId))
      .first();

    if (pending) {
      await ctx.db.delete(pending._id);
    }
  },
});

export const markClerkDeletionFailed = internalMutation({
  args: {
    clerkUserId: v.string(),
    error: v.string(),
  },
  handler: async (ctx, args) => {
    const pending = await ctx.db
      .query("pendingClerkDeletions")
      .withIndex("by_clerkUserId", (q) => q.eq("clerkUserId", args.clerkUserId))
      .first();

    if (pending) {
      await ctx.db.patch(pending._id, {
        attempts: (pending.attempts ?? 0) + 1,
        lastError: args.error,
      });
    }
  },
});

export const processPendingClerkDeletions = internalAction({
  args: {},
  handler: async (ctx) => {
    await scheduleCronHeartbeat(ctx, {
      cron: "process-pending-clerk-deletions",
      expectedEveryMinutes: 5,
    });

    const claimed = await ctx.runMutation(internal.clerkDeletion.claimPendingClerkDeletions, {
      limit: 25,
      lockTtlMs: 10 * 60 * 1000,
    });

    for (const item of claimed) {
      try {
        await deleteClerkUser(item.clerkUserId);
        console.log(`[processPendingClerkDeletions] Successfully deleted Clerk user: ${item.clerkUserId}`);

        await ctx.runMutation(internal.clerkDeletion.deletePendingClerkDeletion, {
          clerkUserId: item.clerkUserId,
        });
      } catch (error) {
        console.error(`[processPendingClerkDeletions] Failed to delete Clerk user ${item.clerkUserId}:`, error);

        await ctx.runMutation(internal.clerkDeletion.markClerkDeletionFailed, {
          clerkUserId: item.clerkUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  },
});