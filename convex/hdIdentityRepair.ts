import { internalMutation } from "./_generated/server";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { writeAuditLog } from "./auditLog";

/**
 * One-off repair for Huckleberry Drive accounts whose Clerk identity was
 * never linked to the shared `users` row.
 *
 * Background
 * ----------
 * `apps/huckleberry-drive` authenticates against its own Clerk application.
 * The shared `users` row stores the apps/platform identity in `userId` and
 * the drive identity in `clerkId`. Several rows were created before that
 * split (or were re-keyed by the old `syncUser` behaviour), so the drive
 * identity is absent from the row and the drive app cannot resolve them.
 *
 * Some of those accounts also left references behind under the **drive**
 * Clerk id while the row now carries the platform id:
 *
 *   - `instructorUploads.instructorId`
 *   - `videoEditorAssignments.instructorId`
 *   - a soft-deleted duplicate `users` row and `instructors` profile keyed
 *     to the drive id (which shadows the live row on `by_userId` lookups)
 *
 * This mutation, in one transaction:
 *   1. validates the canonical row (live, same email) and that no other live
 *      row already owns the drive identity;
 *   2. moves drive-id uploads and video-editor assignments to the canonical
 *      `users.userId` (refusing on assignment collisions rather than
 *      dropping an editor's scope);
 *   3. writes the drive id into `users.clerkId`;
 *   4. tombstones an optional soft-deleted duplicate row (and any deleted
 *      `instructors` profiles keyed to it) so `by_userId` / `by_clerkId`
 *      resolve the canonical row;
 *   5. writes an audit row for every step.
 *
 * Safe to dry-run and idempotent: a second run finds nothing to move and
 * recognises the tombstoned row.
 *
 * Runbook (production):
 *
 *   npx convex run hdIdentityRepair:linkDriveAccount \
 *     '{"email":"...","canonicalUserId":"user_...","driveClerkUserId":"user_...","dryRun":true}'
 *
 * Repeat without `dryRun`, then verify the drive lookup resolves the
 * canonical row and the instructor's files appear in the drive dashboard.
 */
export const linkDriveAccount = internalMutation({
  args: {
    email: v.string(),
    /** `users.userId` of the row to keep (the apps/platform identity). */
    canonicalUserId: v.string(),
    /** Clerk id from the Huckleberry Drive application. */
    driveClerkUserId: v.string(),
    /**
     * Optional soft-deleted duplicate row keyed to the drive id. It is
     * tombstoned so it cannot shadow the canonical row.
     */
    staleUserId: v.optional(v.string()),
    /**
     * Optional. When the canonical row already holds a *different* real
     * Clerk link, pass its current value here to confirm the replacement.
     * Without it the repair refuses rather than silently unlinking another
     * app account.
     */
    expectedExistingClerkId: v.optional(v.string()),
    dryRun: v.optional(v.boolean()),
    note: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun === true;
    const note = args.note ?? "linkDriveAccount";
    const normalizedEmail = args.email.trim().toLowerCase();

    if (!normalizedEmail) {
      throw new Error("linkDriveAccount: email is required");
    }
    if (args.canonicalUserId === args.driveClerkUserId) {
      throw new Error(
        "linkDriveAccount: canonicalUserId and driveClerkUserId must differ",
      );
    }
    if (args.staleUserId && args.staleUserId === args.canonicalUserId) {
      throw new Error(
        "linkDriveAccount: staleUserId must differ from canonicalUserId",
      );
    }

    const canonical = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.canonicalUserId))
      .first();
    if (!canonical) {
      throw new Error(
        `linkDriveAccount: canonical user ${args.canonicalUserId} not found`,
      );
    }
    if (canonical.deletedAt !== undefined || canonical.hardDeletedAt !== undefined) {
      throw new Error(
        `linkDriveAccount: canonical user ${canonical._id} is deleted; refusing to link`,
      );
    }
    if ((canonical.email ?? "").trim().toLowerCase() !== normalizedEmail) {
      throw new Error(
        `linkDriveAccount: canonical user email ${canonical.email ?? "<empty>"} does not match ${normalizedEmail}`,
      );
    }

    // Never silently replace a *different* real Clerk link. `clerkId` is the
    // secondary identity for another app; a stale prep that overwrites a
    // newer link would lock that app's users out.
    const currentClerkId = canonical.clerkId;
    const alreadyUnlinkedOrOurs =
      currentClerkId === canonical.userId ||
      currentClerkId === args.driveClerkUserId ||
      currentClerkId.startsWith("migrated_") ||
      currentClerkId.startsWith("placeholder_");
    if (!alreadyUnlinkedOrOurs) {
      if (args.expectedExistingClerkId === undefined) {
        throw new Error(
          `linkDriveAccount: canonical user ${canonical._id} already has a different Clerk link (${currentClerkId}); pass expectedExistingClerkId to replace it`,
        );
      }
      if (args.expectedExistingClerkId !== currentClerkId) {
        throw new Error(
          `linkDriveAccount: expectedExistingClerkId=${args.expectedExistingClerkId} does not match current clerkId=${currentClerkId}; refusing`,
        );
      }
    }

    const tombstone = (id: string) => `deleted_${id}`;

    // A different row must not already own the drive identity on EITHER
    // index. `getUserByClerkId` checks `by_userId` first, so a row keyed to
    // the drive id as its primary `userId` shadows the canonical row even
    // when `clerkId` points elsewhere. Resolve both indexes and require any
    // deleted owner to be the row we are about to tombstone.
    const ownersByIdentity = new Map<string, Doc<"users">>();
    const byUserId = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", args.driveClerkUserId))
      .first();
    if (byUserId && byUserId._id !== canonical._id) {
      ownersByIdentity.set(byUserId._id, byUserId);
    }
    const byClerkId = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", args.driveClerkUserId))
      .first();
    if (byClerkId && byClerkId._id !== canonical._id) {
      ownersByIdentity.set(byClerkId._id, byClerkId);
    }
    for (const owner of ownersByIdentity.values()) {
      if (owner.deletedAt === undefined && owner.hardDeletedAt === undefined) {
        throw new Error(
          `linkDriveAccount: drive Clerk user ${args.driveClerkUserId} is already linked to live user ${owner._id} (userId=${owner.userId})`,
        );
      }
      if (!args.staleUserId || owner.userId !== args.staleUserId) {
        throw new Error(
          `linkDriveAccount: drive Clerk user ${args.driveClerkUserId} is held by deleted user ${owner._id} (userId=${owner.userId}); pass its userId as staleUserId to tombstone it`,
        );
      }
    }

    // Resolve the optional soft-deleted duplicate. Accept the already
    // tombstoned form so repeat runs are idempotent.
    let stale: Doc<"users"> | null = null;
    let staleAlreadyTombstoned = false;
    if (args.staleUserId) {
      stale = await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", args.staleUserId!))
        .first();
      if (!stale) {
        const tombstoned = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", tombstone(args.staleUserId!)))
          .first();
        if (tombstoned) {
          stale = tombstoned;
          staleAlreadyTombstoned = true;
        } else {
          throw new Error(
            `linkDriveAccount: stale user ${args.staleUserId} not found`,
          );
        }
      }
      if (stale._id === canonical._id) {
        throw new Error("linkDriveAccount: stale row is the canonical row");
      }
      if (stale.deletedAt === undefined && stale.hardDeletedAt === undefined) {
        throw new Error(
          `linkDriveAccount: stale user ${stale._id} is live; refusing to tombstone a live account`,
        );
      }
    }

    if (stale && !staleAlreadyTombstoned) {
      if (stale.userId !== stale.clerkId) {
        throw new Error(
          `linkDriveAccount: stale user ${stale._id} has divergent userId=${stale.userId} / clerkId=${stale.clerkId}; refusing to re-key`,
        );
      }
      if ((stale.email ?? "").trim().toLowerCase() !== normalizedEmail) {
        throw new Error(
          `linkDriveAccount: stale user email ${stale.email ?? "<empty>"} does not match ${normalizedEmail}`,
        );
      }
    }

    // Drive-era records keyed to the drive identity.
    const uploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.driveClerkUserId))
      .collect();
    const assignments = await ctx.db
      .query("videoEditorAssignments")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.driveClerkUserId))
      .collect();

    const assignmentCollisions: Array<{
      staleAssignmentId: string;
      existingAssignmentId: string;
      videoEditorId: string;
    }> = [];
    for (const assignment of assignments) {
      const counterpart = await ctx.db
        .query("videoEditorAssignments")
        .withIndex("by_videoEditorId_instructorId", (q) =>
          q
            .eq("videoEditorId", assignment.videoEditorId)
            .eq("instructorId", args.canonicalUserId),
        )
        .first();
      if (counterpart) {
        assignmentCollisions.push({
          staleAssignmentId: assignment._id,
          existingAssignmentId: counterpart._id,
          videoEditorId: assignment.videoEditorId,
        });
      }
    }
    if (assignmentCollisions.length > 0) {
      throw new Error(
        `linkDriveAccount: ${assignmentCollisions.length} video-editor assignment(s) already exist for ${args.canonicalUserId}; resolve the collisions first (${JSON.stringify(assignmentCollisions)})`,
      );
    }

    // Deleted instructor profiles keyed to the stale identity must move too,
    // otherwise instructor lookups keep finding the retired profile.
    const staleProfiles =
      stale && !staleAlreadyTombstoned
        ? await ctx.db
            .query("instructors")
            .withIndex("by_userId", (q) => q.eq("userId", stale!.userId))
            .collect()
        : [];
    const liveStaleProfile = staleProfiles.find(
      (profile) => profile.deletedAt === undefined,
    );
    if (liveStaleProfile) {
      throw new Error(
        `linkDriveAccount: stale identity still owns live instructor profile ${liveStaleProfile._id}; soft-delete it first`,
      );
    }

    const plan = {
      note,
      dryRun,
      email: normalizedEmail,
      canonical: {
        _id: canonical._id,
        userId: canonical.userId,
        clerkId: canonical.clerkId,
        alreadyLinked: canonical.clerkId === args.driveClerkUserId,
      },
      driveClerkUserId: args.driveClerkUserId,
      staleUser: stale
        ? {
            _id: stale._id,
            userId: stale.userId,
            clerkId: stale.clerkId,
            alreadyTombstoned: staleAlreadyTombstoned,
          }
        : null,
      uploadsToReassign: uploads.length,
      assignmentsToReassign: assignments.length,
      instructorProfilesToTombstone: staleProfiles.length,
    };

    if (dryRun) {
      return { applied: false, plan };
    }

    const now = Date.now();
    const applied: Array<{ action: string; targetType: string; targetId: string }> = [];

    if (canonical.clerkId !== args.driveClerkUserId) {
      await ctx.db.patch(canonical._id, { clerkId: args.driveClerkUserId });
    }
    applied.push({
      action: "link_drive_clerk_identity",
      targetType: "user",
      targetId: canonical.userId,
    });

    for (const upload of uploads) {
      await ctx.db.patch(upload._id, {
        instructorId: args.canonicalUserId,
        updatedAt: now,
      });
    }
    if (uploads.length > 0) {
      applied.push({
        action: "reassign_drive_instructor_uploads",
        targetType: "user",
        targetId: canonical.userId,
      });
    }

    for (const assignment of assignments) {
      await ctx.db.patch(assignment._id, { instructorId: args.canonicalUserId });
    }
    if (assignments.length > 0) {
      applied.push({
        action: "reassign_drive_video_editor_assignments",
        targetType: "user",
        targetId: canonical.userId,
      });
    }

    if (stale && !staleAlreadyTombstoned) {
      const tombstonedId = tombstone(stale.userId);
      await ctx.db.patch(stale._id, {
        userId: tombstonedId,
        clerkId: tombstonedId,
      });
      for (const profile of staleProfiles) {
        if (profile.userId !== tombstonedId) {
          await ctx.db.patch(profile._id, { userId: tombstonedId });
        }
      }
      applied.push({
        action: "tombstone_stale_drive_identity",
        targetType: "user",
        targetId: stale.userId,
      });
    }

    await writeAuditLog(ctx, {
      actorId: "hd-identity-repair",
      actorRole: "system",
      action: "link_drive_account",
      targetType: "user",
      targetId: canonical.userId,
      details: `Linked drive Clerk user ${args.driveClerkUserId} to ${canonical.userId} (${normalizedEmail}); moved ${uploads.length} upload(s) and ${assignments.length} assignment(s)${stale ? `; tombstoned ${stale.userId}` : ""}.`,
      metadata: {
        note,
        driveClerkUserId: args.driveClerkUserId,
        canonicalUserId: args.canonicalUserId,
        staleUserId: args.staleUserId ?? null,
        uploadsReassigned: uploads.length,
        assignmentsReassigned: assignments.length,
        profilesTombstoned: staleProfiles.length,
      },
    });

    return { applied: true, plan, appliedSteps: applied };
  },
});
