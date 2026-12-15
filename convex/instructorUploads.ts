import { mutation, query, internalMutation, internalQuery, internalAction, action } from "./_generated/server";
import { env } from "./_generated/server";
import type { GenericQueryCtx } from "convex/server";
import type { MutationCtx } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import type { DataModel, Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { applyCounterDelta, computeFullAggregate } from "./storageCounter";

/**
 * Migrates an instructor upload record from legacy system.
 * Matches by instructorId and createdAt, updates existing record or creates new.
 */
export const migrateInstructorUpload = internalMutation({
  args: {
    instructorId: v.string(),
    filename: v.string(),
    originalName: v.string(),
    contentType: v.string(),
    size: v.number(),
    b2FileId: v.optional(v.string()),
    b2UploadId: v.optional(v.string()),
    b2PartEtags: v.optional(v.string()),
    status: v.optional(v.union(v.literal("pending"), v.literal("uploading"), v.literal("completed"), v.literal("archived"), v.literal("failed"), v.literal("deleted"))),
    errorMessage: v.optional(v.string()),
    archivedAt: v.optional(v.number()),
    s3Key: v.optional(v.string()),
    s3Url: v.optional(v.string()),
    transferStatus: v.optional(v.union(v.literal("pending"), v.literal("transferring"), v.literal("completed"), v.literal("failed"))),
    transferRetryCount: v.optional(v.number()),
    notifiedAt: v.optional(v.number()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existingByInstructorCreatedAt = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) =>
        q.eq("instructorId", args.instructorId)
      )
      .filter((q) => {
        if (!args.createdAt) return q.neq(q.field("_creationTime"), 0);
        return q.eq(q.field("createdAt"), args.createdAt);
      })
      .first();

    if (existingByInstructorCreatedAt) {
      const updates: Record<string, unknown> = {};
      if (args.filename) updates.filename = args.filename;
      if (args.originalName) updates.originalName = args.originalName;
      if (args.contentType) updates.contentType = args.contentType;
      if (args.size) updates.size = args.size;
      if (args.b2FileId !== undefined) updates.b2FileId = args.b2FileId;
      if (args.b2UploadId !== undefined) updates.b2UploadId = args.b2UploadId;
      if (args.b2PartEtags !== undefined) updates.b2PartEtags = args.b2PartEtags;
      if (args.status) updates.status = args.status;
      if (args.errorMessage !== undefined) updates.errorMessage = args.errorMessage;
      if (args.archivedAt) updates.archivedAt = args.archivedAt;
      if (args.s3Key !== undefined) updates.s3Key = args.s3Key;
      if (args.s3Url !== undefined) updates.s3Url = args.s3Url;
      if (args.transferStatus !== undefined) updates.transferStatus = args.transferStatus;
      if (args.transferRetryCount !== undefined) updates.transferRetryCount = args.transferRetryCount;
      if (args.notifiedAt !== undefined) updates.notifiedAt = args.notifiedAt;
      if (args.updatedAt) updates.updatedAt = args.updatedAt;
      if (args.deletedAt !== undefined) updates.deletedAt = args.deletedAt;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existingByInstructorCreatedAt._id, updates);
      }
      return { action: "updated", id: existingByInstructorCreatedAt._id };
    }

    const insertResult = await ctx.db.insert("instructorUploads", {
      instructorId: args.instructorId,
      filename: args.filename,
      originalName: args.originalName,
      contentType: args.contentType,
      size: args.size,
      b2FileId: args.b2FileId ?? undefined,
      b2UploadId: args.b2UploadId ?? undefined,
      b2PartEtags: args.b2PartEtags ?? undefined,
      status: args.status ?? "pending",
      errorMessage: args.errorMessage ?? undefined,
      archivedAt: args.archivedAt ?? undefined,
      s3Key: args.s3Key ?? undefined,
      s3Url: args.s3Url ?? undefined,
      transferStatus: args.transferStatus ?? undefined,
      transferRetryCount: args.transferRetryCount ?? 0,
      notifiedAt: args.notifiedAt ?? undefined,
      createdAt: args.createdAt ?? Date.now(),
      updatedAt: args.updatedAt ?? Date.now(),
      deletedAt: args.deletedAt ?? undefined,
    });

    return { action: "inserted", id: insertResult };
  },
});

export const getUploadById = query({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
  },
});

export const getUploadsByIds = query({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const uploads: Doc<"instructorUploads">[] = [];
    for (const id of args.ids) {
      const upload = await ctx.db
        .query("instructorUploads")
        .withIndex("by_legacyId", (q) => q.eq("legacyId", id))
        .first();
      if (upload) {
        uploads.push(upload);
      }
    }
    return uploads;
  },
});

export const getInstructorUploads = query({
  args: { instructorId: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

export const getUploadsForInstructors = query({
  args: { instructorIds: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (args.instructorIds.length === 0) return [];
    const allUploads: Doc<"instructorUploads">[] = [];
    for (const instructorId of args.instructorIds) {
      const uploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_instructorId", (q) => q.eq("instructorId", instructorId))
        .collect();
      allUploads.push(...uploads);
    }
    return allUploads.sort((a, b) => (b.createdAt ?? b._creationTime) - (a.createdAt ?? a._creationTime));
  },
});

async function getAuthenticatedUser(
  ctx: GenericQueryCtx<DataModel>
): Promise<Doc<"users"> | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    return null;
  }

  const byUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
    .first();
  return byUserId ?? await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
    .first();
}

/**
 * Authorization check for editor-scoped queries. Callers may only read
 * data about themselves, unless they are an admin. Without this,
 * public queries that take a videoEditorId argument would let any
 * signed-in caller read another editor's storage footprint.
 */
async function requireAdminOrSelfVideoEditor(
  ctx: GenericQueryCtx<DataModel>,
  videoEditorId: string
): Promise<void> {
  const caller = await getAuthenticatedUser(ctx);
  if (!caller) {
    throw new Error("Unauthorized: authentication required");
  }

  // The caller may authenticate with a Clerk ID that differs from the
  // canonical users.userId used to key assignments. Allow access when the
  // caller's userId or clerkId matches the requested videoEditorId.
  if (
    caller.userId === videoEditorId ||
    caller.clerkId === videoEditorId
  ) {
    return;
  }

  if (caller.role !== "admin") {
    throw new Error("Forbidden: only the editor or an admin can read this data");
  }
}

async function getVideoEditorStorageUsed(
  ctx: GenericQueryCtx<DataModel>,
  videoEditorId: string,
  instructorId: string
): Promise<number> {
  const uploads = await ctx.db
    .query("instructorUploads")
    .withIndex("by_uploadedById_instructorId", (q) =>
      q.eq("uploadedById", videoEditorId).eq("instructorId", instructorId)
    )
    .collect();

  let usedBytes = 0;
  for (const upload of uploads) {
    if (upload.status !== "deleted" && upload.status !== "deleting") {
      usedBytes += upload.size;
    }
  }
  return usedBytes;
}

async function hasActiveVideoEditorAssignment(
  ctx: GenericQueryCtx<DataModel>,
  videoEditorId: string,
  instructorId: string | undefined
): Promise<boolean> {
  if (instructorId === undefined) {
    // Unassigned uploads are not scoped to an instructor, so "assignment"
    // means the editor still has at least one active assignment of any
    // kind. Used by the delete path only.
    const allAssignments = await ctx.db
      .query("videoEditorAssignments")
      .withIndex("by_videoEditorId", (q) => q.eq("videoEditorId", videoEditorId))
      .collect();
    return allAssignments.length > 0;
  }
  const specific = await ctx.db
    .query("videoEditorAssignments")
    .withIndex("by_videoEditorId_instructorId", (q) =>
      q.eq("videoEditorId", videoEditorId).eq("instructorId", instructorId)
    )
    .first();
  if (specific) {
    return true;
  }
  const allAssignments = await ctx.db
    .query("videoEditorAssignments")
    .withIndex("by_videoEditorId", (q) => q.eq("videoEditorId", videoEditorId))
    .collect();
  return allAssignments.some((a) => a.instructorId === undefined);
}

async function requireDeleteAccess(
  ctx: GenericQueryCtx<DataModel>,
  upload: Doc<"instructorUploads">
): Promise<void> {
  const caller = await getAuthenticatedUser(ctx);
  if (!caller) {
    throw new Error("Unauthorized: authentication required");
  }

  if (caller.role === "admin") {
    return;
  }

  if (caller.role === "instructor" && upload.instructorId === caller.userId) {
    return;
  }

  if (
    caller.role === "video_editor" &&
    upload.uploadedById === caller.userId &&
    (await hasActiveVideoEditorAssignment(ctx, caller.userId, upload.instructorId))
  ) {
    return;
  }

  // Cleanup fallback: a video editor may always delete an upload they own
  // if it is still in-progress (pending/uploading). This is the cleanup
  // path for /api/uploads/abort, which aborts the B2 multipart first
  // and then calls softDeleteUpload. Without this fallback, revoking an
  // editor's open access mid-multipart-upload would leave the Convex
  // row stuck in 'uploading' (B2 was aborted, but the row could not be
  // marked deleted). The grace window is not enforced here because
  // deletion never adds new data to storage; it is purely a cleanup.
  //
  // Note: softDeleteUpload is reachable from any caller with a valid
  // Convex auth identity (mutation-level). Only /api/uploads/abort
  // actually invokes it, and the route always aborts B2 first. If an
  // admin tool or another internal client calls softDeleteUpload
  // directly on an in-progress row without first aborting B2, that
  // caller is responsible for cleaning up multipart state separately.
  // This is documented as a known property in the public docs.
  if (
    caller.role === "video_editor" &&
    upload.uploadedById === caller.userId &&
    (upload.status === "pending" || upload.status === "uploading")
  ) {
    return;
  }

  throw new Error("Forbidden: you can only delete uploads you own or are assigned to");
}

async function requireAdminDeleteAccess(
  ctx: GenericQueryCtx<DataModel>
): Promise<void> {
  const caller = await getAuthenticatedUser(ctx);
  if (!caller) {
    throw new Error("Unauthorized: authentication required");
  }

  if (caller.role !== "admin") {
    throw new Error("Forbidden: only admins can permanently delete uploads");
  }
}

/**
 * Validate that `instructorId` points at an active instructor. Used for
 * delegated uploads (video editors) and for admin reassignment of an
 * unassigned file. Callers that upload to their own storage are exempt
 * (see the `isSelfUpload` checks at the call sites).
 */
async function assertActiveInstructorTarget(
  ctx: GenericQueryCtx<DataModel>,
  instructorId: string
): Promise<void> {
  // The authoritative HD target is the users row: uploads and assignments
  // are keyed by `users.userId`. The public `instructors` profile is
  // optional (the seeded profiles are not linked), but if a profile exists
  // its soft-delete still means the instructor was decommissioned.
  const targetUser = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", instructorId))
    .first();
  if (!targetUser) {
    throw new ConvexError("Target instructor not found");
  }
  if (targetUser.deletedAt !== undefined) {
    throw new ConvexError("Target instructor is no longer active");
  }
  // Role changes must also be rejected: a former instructor's userId must
  // not receive files just because it still exists.
  if (targetUser.role !== "instructor") {
    throw new ConvexError("Target is no longer an instructor");
  }

  const targetInstructor = await ctx.db
    .query("instructors")
    .withIndex("by_userId", (q) => q.eq("userId", instructorId))
    .first();
  if (targetInstructor?.deletedAt !== undefined) {
    throw new ConvexError("Target instructor profile is no longer active");
  }
}

/**
 * Non-throwing version of `assertActiveInstructorTarget`, used to
 * decide whether an editor still has at least one usable assignment.
 * A specific assignment row can outlive the instructor it points at
 * (deleted profile or role removed), and such a row must not grant
 * upload rights on its own.
 */
async function isActiveInstructorTarget(
  ctx: GenericQueryCtx<DataModel>,
  instructorId: string
): Promise<boolean> {
  const targetUser = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", instructorId))
    .first();
  if (
    targetUser === null ||
    targetUser.deletedAt !== undefined ||
    targetUser.role !== "instructor"
  ) {
    return false;
  }

  const targetInstructor = await ctx.db
    .query("instructors")
    .withIndex("by_userId", (q) => q.eq("userId", instructorId))
    .first();
  if (targetInstructor?.deletedAt !== undefined) {
    return false;
  }
  return true;
}

/**
 * Read a video editor's total active storage usage across every
 * instructor (including unassigned uploads). Prefers the denormalized
 * counter, falling back to a full aggregate scan when the counter has
 * not been backfilled yet. Quota-limited editors can only upload
 * unassigned when we can verify their total usage, so a failed scan
 * fails closed.
 */
async function getVideoEditorTotalUsed(
  ctx: MutationCtx,
  videoEditorId: string
): Promise<number> {
  const counter = await ctx.db
    .query("videoEditorStorageStats")
    .withIndex("by_videoEditorId", (q) =>
      q.eq("videoEditorId", videoEditorId)
    )
    .first();

  if (counter && counter.lastUpdatedAt !== 0) {
    return counter.usedBytes;
  }

  try {
    const aggregate = await computeFullAggregate(ctx, videoEditorId);
    return aggregate.usedBytes;
  } catch (error) {
    console.error(
      "[instructorUploads] failed to verify total usage for quota-limited unassigned upload",
      {
        videoEditorId,
        error: error instanceof Error ? error.message : String(error),
      }
    );
    throw new Error(
      "Unable to verify storage quota for unassigned upload; please retry"
    );
  }
}

export const createUpload = mutation({
  args: {
    id: v.string(),
    // Unassigned uploads omit `instructorId`. The explicit `undefined`
    // distinguishes "assign later" from the `/api/uploads/initiate`
    // route's legacy "no instructorId means upload to myself" fallback
    // for instructors and admins.
    instructorId: v.optional(v.string()),
    filename: v.string(),
    originalName: v.string(),
    contentType: v.string(),
    size: v.number(),
    uploadedById: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const caller = await getAuthenticatedUser(ctx);
    if (!caller) {
      throw new Error("Unauthorized: authentication required");
    }

    const targetInstructorId = args.instructorId;

    // Validate that the target instructor exists before accepting an
    // editor's upload. Without this, an editor with open access could
    // submit an arbitrary or stale `instructorId` and create a file row
    // + B2 object with no real instructor behind it. The page-side
    // dropdown filters instructors, but server-side validation is
    // required because the client cannot be trusted.
    //
    // Instructors uploading to their own storage are exempt: an admin
    // may grant an existing user the `instructor` role without
    // creating a profile row yet, and we should not block that
    // instructor from working in the meantime. The /api/uploads/initiate
    // route aborts the B2 multipart session if the mutation rejects, so
    // there is no orphaned state.
    //
    // Admins uploading under their own user ID are exempt for the same
    // reason — admin uploads target the admin's own user ID without
    // needing an instructor profile.
    //
    // Unassigned uploads (`targetInstructorId === undefined`) skip this
    // validation entirely: there is no instructor to validate until an
    // admin assigns one later.
    if (targetInstructorId !== undefined) {
      const isSelfUpload =
        (caller.role === "instructor" && targetInstructorId === caller.userId) ||
        (caller.role === "admin" && targetInstructorId === caller.userId);
      if (!isSelfUpload) {
        await assertActiveInstructorTarget(ctx, targetInstructorId);
      }
    }

    // Caps are enforced based on the authenticated caller's role, not the
    // caller-supplied uploadedById, so spoofed identities cannot bypass
    // storage limits. Instructors have no storage cap; only video editors
    // with an explicit per-instructor quota are limited.
    if (caller.role === "instructor") {
      if (targetInstructorId === undefined) {
        throw new Error("Instructors can only upload to their own storage");
      }
      if (args.uploadedById && args.uploadedById !== caller.userId) {
        throw new Error("Instructors can only upload to their own storage");
      }
      if (targetInstructorId !== caller.userId) {
        throw new Error("Instructors can only upload to their own storage");
      }
    } else if (caller.role === "video_editor") {
      if (!args.uploadedById || args.uploadedById !== caller.userId) {
        throw new Error("Video editor uploads must be performed under their own identity");
      }
      const assignments = await ctx.db
        .query("videoEditorAssignments")
        .withIndex("by_videoEditorId", (q) => q.eq("videoEditorId", caller.userId))
        .collect();

      if (targetInstructorId === undefined) {
        // Unassigned upload: the editor must still have at least one
        // active assignment (open or specific), otherwise they have no
        // upload rights at all.
        if (assignments.length === 0) {
          throw new Error("You are not assigned to any instructor");
        }

        // Quota: open access is unlimited (matching the per-instructor
        // rule). When the editor only has specific assignments, enforce
        // the sum of their quotas as a single cap so an unassigned
        // upload cannot be used to bypass a per-instructor quota. If any
        // specific assignment has no quota, the editor is unlimited
        // under the existing semantics.
        const hasOpenAssignment = assignments.some(
          (a) => a.instructorId === undefined
        );
        const specificAssignments = assignments.filter(
          (a) => a.instructorId !== undefined
        );

        // Filter out stale specific assignments (instructor soft-deleted
        // or role removed) before calculating eligibility and quotas.
        // Otherwise a stale quota-less row would silently remove the cap
        // for an otherwise quota-limited editor, and a stale row with a
        // quota would inflate it. Open access has no instructor to
        // validate, so it always qualifies.
        const activeSpecificAssignments: Array<{
          instructorId?: string;
          storageQuotaBytes?: number;
        }> = [];
        for (const assignment of specificAssignments) {
          if (assignment.instructorId === undefined) continue;
          if (
            await isActiveInstructorTarget(ctx, assignment.instructorId)
          ) {
            activeSpecificAssignments.push(assignment);
          }
        }

        if (!hasOpenAssignment && activeSpecificAssignments.length === 0) {
          throw new Error("You are not assigned to any instructor");
        }

        const everySpecificAssignmentHasQuota =
          !hasOpenAssignment &&
          activeSpecificAssignments.length > 0 &&
          activeSpecificAssignments.every(
            (a) => a.storageQuotaBytes !== undefined
          );

        if (everySpecificAssignmentHasQuota) {
          const totalQuota = activeSpecificAssignments.reduce(
            (sum, a) => sum + (a.storageQuotaBytes ?? 0),
            0
          );
          const editorUsed = await getVideoEditorTotalUsed(ctx, caller.userId);
          if (editorUsed + args.size > totalQuota) {
            throw new Error(
              `Video editor storage quota exceeded: editor has ${editorUsed} bytes, attempting to add ${args.size} bytes, quota is ${totalQuota} bytes`
            );
          }
        }
      } else {
        const specificAssignment = assignments.find(
          (a) => a.instructorId === targetInstructorId
        );
        const openAssignment = assignments.find(
          (a) => a.instructorId === undefined
        );
        if (!specificAssignment && !openAssignment) {
          throw new Error("You are not assigned to this instructor");
        }
        // PR-quotas: enforce a per-editor per-instructor quota when one
        // is set on a specific assignment. Open assignments have no
        // quota.
        const quota = specificAssignment?.storageQuotaBytes;
        if (quota !== undefined) {
          const editorUsed = await getVideoEditorStorageUsed(
            ctx,
            caller.userId,
            targetInstructorId
          );
          if (editorUsed + args.size > quota) {
            throw new Error(
              `Video editor storage quota exceeded: editor has ${editorUsed} bytes, attempting to add ${args.size} bytes, quota is ${quota} bytes`
            );
          }
        }
      }
    } else if (caller.role === "admin") {
      // Admins may upload unassigned. They may not upload "on behalf of"
      // another user: `uploadedById` is what grants access to an
      // unassigned file before it is assigned.
      if (
        args.uploadedById !== undefined &&
        args.uploadedById !== caller.userId
      ) {
        throw new Error("Admins cannot upload on behalf of another user");
      }
    } else {
      throw new Error("Forbidden: only instructors, admins, and video editors can upload");
    }

    await ctx.db.insert("instructorUploads", {
      instructorId: targetInstructorId,
      filename: args.filename,
      originalName: args.originalName,
      contentType: args.contentType,
      size: args.size,
      status: "pending",
      transferRetryCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      legacyId: args.id,
      uploadedById: args.uploadedById ?? undefined,
    });
    // HUC-58: increment the video editor's denormalized storage
    // counter atomically with the row insert. `pending` is an active
    // status, so the counter gains `size` bytes and 1 file.
    await applyCounterDelta(ctx, {
      uploadedById: args.uploadedById,
      size: args.size,
      fromStatus: undefined,
      toStatus: "pending",
    });
    return await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
  },
});

/**
 * Assign an instructor to an upload. Admins use this to triage files
 * uploaded without an instructor. The B2 object key is intentionally
 * left unchanged (`.../unassigned/...`): the key is an opaque storage
 * path, and moving objects would require a costly copy+delete against
 * B2 for no product benefit.
 *
 * Reassignment is also allowed so an admin can correct a mistake, and
 * `null` unassigns the file (moving it back into the triage queue). The
 * editor's total usage counter is unaffected by the instructor label,
 * but the target instructor's per-editor quota is enforced so a
 * reassignment cannot silently push the editor past a configured cap.
 * Unassigning has no quota to enforce.
 */
export const assignUploadInstructor = mutation({
  args: {
    id: v.string(),
    // `null` unassigns the file; a string assigns/reassigns it.
    instructorId: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const caller = await getAuthenticatedUser(ctx);
    if (!caller) {
      throw new Error("Unauthorized: authentication required");
    }
    if (caller.role !== "admin") {
      throw new ConvexError("Forbidden: only admins can assign an instructor");
    }

    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
    if (!upload) {
      throw new ConvexError("Upload not found");
    }
    if (upload.status === "deleted" || upload.status === "deleting") {
      throw new ConvexError("Cannot assign a deleted upload");
    }
    // Reassigning mid-upload can strand the multipart session: the
    // completion route authorizes against the file's current instructor,
    // and the uploader may not have access to the newly assigned one.
    if (upload.status === "pending" || upload.status === "uploading") {
      throw new ConvexError(
        "Cannot assign an instructor while the upload is in progress"
      );
    }

    const nextInstructorId = args.instructorId ?? undefined;

    if (upload.instructorId === nextInstructorId) {
      return { success: true, action: "noop" as const };
    }

    if (nextInstructorId !== undefined) {
      await assertActiveInstructorTarget(ctx, nextInstructorId);

      // If a video editor uploaded this file, moving it under a
      // quota-bearing instructor must not silently exceed that
      // instructor's cap. The editor's upload was not counted against
      // this instructor while unassigned, so `used + size` is the
      // post-assignment total. Reassignment from another instructor is
      // safe to check the same way: the target instructor's usage does
      // not include this row.
      if (upload.uploadedById !== undefined) {
        const assignment = await ctx.db
          .query("videoEditorAssignments")
          .withIndex("by_videoEditorId_instructorId", (q) =>
            q
              .eq("videoEditorId", upload.uploadedById as string)
              .eq("instructorId", nextInstructorId)
          )
          .first();
        const quota = assignment?.storageQuotaBytes;
        if (quota !== undefined) {
          const editorUsed = await getVideoEditorStorageUsed(
            ctx,
            upload.uploadedById,
            nextInstructorId
          );
          if (editorUsed + upload.size > quota) {
            throw new ConvexError(
              `Video editor storage quota exceeded: editor has ${editorUsed} bytes, attempting to assign ${upload.size} bytes, quota is ${quota} bytes`
            );
          }
        }
      }
    }

    await ctx.db.patch(upload._id, {
      // `undefined` removes the field (unassigned).
      instructorId: nextInstructorId,
      updatedAt: Date.now(),
    });

    // Changing the instructor invalidates existing share links: an
    // unassigned file must not remain shareable, and a reassigned file
    // must not keep serving the previous instructor from a cached share.
    // Marking the rows revoked updates the share list and the live
    // resolve; the Edge Worker also calls `isShareDownloadable` on cache
    // hits so cached entries stop on the next request.
    const shares = await ctx.db
      .query("hdShareLinks")
      .withIndex("by_uploadId", (q) => q.eq("uploadId", upload._id))
      .collect();
    const now = Date.now();
    for (const share of shares) {
      if (share.revokedAt === undefined) {
        await ctx.db.patch(share._id, { revokedAt: now });
      }
    }

    return {
      success: true,
      action:
        nextInstructorId === undefined
          ? ("unassigned" as const)
          : ("assigned" as const),
    };
  },
});

async function requireUploadOwnerOrAdmin(
  ctx: MutationCtx,
  upload: Doc<"instructorUploads">
): Promise<void> {
  const caller = await getAuthenticatedUser(ctx);
  if (!caller) {
    throw new Error("Unauthorized: authentication required");
  }

  if (caller.role === "admin") return;

  const isUploader =
    upload.uploadedById !== undefined &&
    (upload.uploadedById === caller.userId ||
      upload.uploadedById === caller.clerkId);
  const isInstructorSelfUpload =
    upload.uploadedById === undefined &&
    upload.instructorId !== undefined &&
    (upload.instructorId === caller.userId ||
      upload.instructorId === caller.clerkId);
  if (!isUploader && !isInstructorSelfUpload) {
    throw new Error("Forbidden: only the uploader or an admin can update this upload");
  }
}

export const updateUploadStarted = mutation({
  args: {
    id: v.string(),
    b2UploadId: v.string(),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
    if (!upload) return null;
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized: authentication required");
    }
    await requireUploadOwnerOrAdmin(ctx, upload);
    const previousStatus = upload.status;
    await ctx.db.patch(upload._id, {
      b2UploadId: args.b2UploadId,
      status: "uploading",
      updatedAt: Date.now(),
    });
    // HUC-58: pending → uploading is active → active, no counter
    // delta. Kept explicit so future transitions to/from this state
    // are easy to extend.
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "uploading",
    });
    return await ctx.db.get(upload._id);
  },
});

export const markUploadForCleanup = mutation({
  args: {
    id: v.string(),
    b2UploadId: v.string(),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
    if (!upload) return null;
    await requireDeleteAccess(ctx, upload);
    const previousStatus = upload.status;
    await ctx.db.patch(upload._id, {
      b2UploadId: args.b2UploadId,
      status: "deleting",
      deleteAttemptCount: 0,
      updatedAt: Date.now(),
    });
    // HUC-58: active → deleting decrements the counter (deleting is
    // not counted). Idempotent on re-entry (deleting → deleting is
    // a no-op).
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "deleting",
    });
    await ctx.scheduler.runAfter(0, internal.instructorUploads.deleteUploadFromStorage, {
      uploadId: args.id,
      filename: upload.filename ?? undefined,
      s3Key: upload.s3Key ?? undefined,
      b2FileId: upload.b2FileId ?? undefined,
      b2UploadId: args.b2UploadId,
    });
    return await ctx.db.get(upload._id);
  },
});

export const completeUpload = mutation({
  args: {
    id: v.string(),
    b2FileId: v.string(),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
    if (!upload) return null;
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized: authentication required");
    }
    await requireUploadOwnerOrAdmin(ctx, upload);
    const previousStatus = upload.status;
    await ctx.db.patch(upload._id, {
      b2FileId: args.b2FileId,
      status: "completed",
      transferStatus: "pending",
      updatedAt: Date.now(),
    });
    // HUC-58: pending/uploading → completed is active → active, no
    // counter delta. The size was already counted at createUpload.
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "completed",
    });
    return await ctx.db.get(upload._id);
  },
});

export const softDeleteUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
    if (!upload) return null;
    await requireDeleteAccess(ctx, upload);
    const previousStatus = upload.status;
    await ctx.db.patch(upload._id, {
      status: "deleted",
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    });
    // HUC-58: any → deleted decrements the counter. Idempotent on
    // re-entry (deleted → deleted is a no-op).
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "deleted",
    });
    return await ctx.db.get(upload._id);
  },
});

export const deleteUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();

    if (!upload) return { error: "not_found" };
    if (upload.status === "deleted" || upload.status === "deleting") {
      return { error: "already_deleted" };
    }
    await requireDeleteAccess(ctx, upload);
    const previousStatus = upload.status;

    await ctx.db.patch(upload._id, {
      status: "deleting",
      deleteAttemptCount: 0,
      updatedAt: Date.now(),
    });

    // HUC-58: active → deleting decrements the counter. The early-
    // return paths above only fire when the row is already in a
    // terminal state, so we always reach here with previousStatus in
    // {pending, uploading, completed, archived, failed}.
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "deleting",
    });

    if (!upload.filename && !upload.s3Key && !upload.b2FileId && !upload.b2UploadId) {
      await ctx.db.delete(upload._id);
      return { success: true, status: "deleted" };
    }

    await ctx.scheduler.runAfter(0, internal.instructorUploads.deleteUploadFromStorage, {
      uploadId: args.id,
      filename: upload.filename ?? undefined,
      s3Key: upload.s3Key ?? undefined,
      b2FileId: upload.b2FileId ?? undefined,
      b2UploadId: upload.b2UploadId ?? undefined,
    });

    return { success: true, status: "deleting" };
  },
});

export const getUploadByLegacyId = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();
  },
});

async function hmacSha256(key: Uint8Array, data: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key.buffer.slice(key.byteOffset, key.byteOffset + key.byteLength) as ArrayBuffer,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(data));
  return new Uint8Array(signature);
}

async function sha256Hex(data: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

async function toHex(data: Uint8Array): Promise<string> {
  return Array.from(data).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function getAwsSigV4Signature(
  secretKey: string,
  accessKeyId: string,
  region: string,
  service: string,
  host: string,
  canonicalUri: string,
  method: string,
  amzDate: string,
  queryString?: string
): Promise<string> {
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = "UNSIGNED-PAYLOAD";

  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";

  // S3 AbortMultipartUpload requires the query string (e.g., uploadId=...)
  // to be part of the canonical request for SigV4 signing.
  const canonicalQueryString = queryString ? queryString.split("&").sort().join("&") : "";

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(new TextEncoder().encode("AWS4" + secretKey), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = await toHex(await hmacSha256(kSigning, stringToSign));

  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

async function deleteFromB2(b2Key: string): Promise<void> {
  const accessKeyId = process.env.B2_KEY_ID;
  const secretAccessKey = process.env.B2_APPLICATION_KEY;
  const bucket = process.env.B2_BUCKET_NAME || "instructor-uploads";
  const region = process.env.B2_REGION || "us-west-002";
  const endpoint = process.env.B2_ENDPOINT || `https://s3.${region}.backblazeb2.com`;

  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing B2 credentials: B2_KEY_ID and B2_APPLICATION_KEY must be set");
  }

const parsedEndpoint = new URL(endpoint);
  const host = parsedEndpoint.host;
  const pathSegments = b2Key.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  const canonicalUri = `/${bucket}/${pathSegments}`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const authorization = await getAwsSigV4Signature(secretAccessKey, accessKeyId, region, "s3", host, canonicalUri, "DELETE", amzDate);

  const url = `${endpoint}/${bucket}/${pathSegments}`;

  console.log("B2 delete request:", { url, host, region, bucket, b2Key, amzDate });

  const response = await fetch(url, {
    method: "DELETE",
    headers: {
      Authorization: authorization,
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      "x-amz-date": amzDate,
    },
  });

  console.log("B2 delete response:", response.status, response.statusText);
  const body = await response.text();
  console.log("B2 delete body:", body);

if (!response.ok && response.status !== 404) {
    throw new Error(`S3 delete failed: ${response.status} ${response.statusText} - ${body}`);
  }
}

async function abortMultipartUploadFromB2(b2Key: string, uploadId: string): Promise<void> {
  const accessKeyId = process.env.B2_KEY_ID;
  const secretAccessKey = process.env.B2_APPLICATION_KEY;
  const bucket = process.env.B2_BUCKET_NAME || "instructor-uploads";
  const region = process.env.B2_REGION || "us-west-002";
  const endpoint = process.env.B2_ENDPOINT || `https://s3.${region}.backblazeb2.com`;

  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing B2 credentials: B2_KEY_ID and B2_APPLICATION_KEY must be set");
  }

  const parsedEndpoint = new URL(endpoint);
  const host = parsedEndpoint.host;
  const pathSegments = b2Key.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  const queryString = `uploadId=${encodeURIComponent(uploadId)}`;
  const canonicalUri = `/${bucket}/${pathSegments}`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const authorization = await getAwsSigV4Signature(
    secretAccessKey,
    accessKeyId,
    region,
    "s3",
    host,
    canonicalUri,
    "DELETE",
    amzDate,
    queryString
  );

  const url = `${endpoint}/${bucket}/${pathSegments}?${queryString}`;

  console.log("B2 abort multipart upload request:", { url, host, region, bucket, b2Key, uploadId, amzDate });

  const response = await fetch(url, {
    method: "DELETE",
    headers: {
      Authorization: authorization,
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      "x-amz-date": amzDate,
    },
  });

  console.log("B2 abort multipart upload response:", response.status, response.statusText);
  const body = await response.text();
  console.log("B2 abort multipart upload body:", body);

  // 404 is acceptable: the multipart upload may have already been aborted or
  // completed.
  if (!response.ok && response.status !== 404) {
    throw new Error(`S3 abort multipart upload failed: ${response.status} ${response.statusText} - ${body}`);
  }
}

interface B2Auth {
  accountId: string;
  authorizationToken: string;
  apiUrl: string;
}

let b2AuthCache: B2Auth | null = null;
let b2AuthCacheTime: number = 0;
const B2_AUTH_CACHE_TTL = 3600_000; // 1 hour

/**
 * Drive (`B2_BUCKET_NAME` = `huckleberry-drive-files`) native-API auth.
 * Intentionally uses the shared `B2_KEY_ID` / `B2_APPLICATION_KEY` pair —
 * Workspace Storage has its own `WORKSPACE_STORAGE_B2_*` pair. See
 * docs/runbooks/b2-credentials.md.
 */
async function getB2Auth(): Promise<B2Auth> {
  if (b2AuthCache && Date.now() - b2AuthCacheTime < B2_AUTH_CACHE_TTL) {
    return b2AuthCache;
  }

  const keyId = process.env.B2_APPLICATION_KEY_ID || process.env.B2_KEY_ID;
  const applicationKey = process.env.B2_APPLICATION_KEY;

  if (!keyId || !applicationKey) {
    throw new Error("Missing B2 credentials: B2_APPLICATION_KEY_ID (or B2_KEY_ID) and B2_APPLICATION_KEY must be set");
  }

  const credentials = Buffer.from(`${keyId}:${applicationKey}`).toString("base64");

  const response = await fetch("https://api.backblazeb2.com/b2api/v4/b2_authorize_account", {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`B2 authorization failed: ${response.status} ${errorText}`);
  }

  const data = await response.json() as { accountId: string; authorizationToken: string; apiUrl: string };

  b2AuthCache = {
    accountId: data.accountId,
    authorizationToken: data.authorizationToken,
    apiUrl: data.apiUrl,
  };
  b2AuthCacheTime = Date.now();

  return b2AuthCache;
}

async function listFileVersionsInB2(bucketId: string, prefix?: string): Promise<Array<{
  fileId: string;
  fileName: string;
  action: string;
}>> {
  const auth = await getB2Auth();
  const params = new URLSearchParams({ bucketId });
  if (prefix) params.set("prefix", prefix);

  const response = await fetch(`${auth.apiUrl}/b2api/v4/b2_list_file_versions?${params}`, {
    method: "GET",
    headers: {
      Authorization: `B2 ${auth.authorizationToken}`,
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`B2 list_file_versions failed: ${response.status} ${errorText}`);
  }

  const data = await response.json() as { files: Array<{ fileId: string; fileName: string; action: string }> };
  return data.files;
}

async function deleteFileVersionFromB2(fileId: string, fileName: string): Promise<void> {
  const auth = await getB2Auth();

  const response = await fetch(`${auth.apiUrl}/b2api/v4/b2_delete_file_version`, {
    method: "POST",
    headers: {
      Authorization: `B2 ${auth.authorizationToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ fileId, fileName }),
  });

  // 404 is acceptable: the file version may have already been deleted by a
  // previous retry or concurrent cleanup.
  if (!response.ok && response.status !== 404) {
    const errorText = await response.text();
    throw new Error(`B2 delete_file_version failed: ${response.status} ${errorText}`);
  }
}

async function deleteAllVersionsFromB2ByFilename(fileName: string): Promise<{ deleted: number; errors: string[] }> {
  const bucketId = process.env.B2_BUCKET_ID;
  if (!bucketId) {
    throw new Error("B2_BUCKET_ID environment variable is required for B2 native API operations");
  }

  const versions = await listFileVersionsInB2(bucketId, fileName);
  const fileVersions = versions.filter(v => v.fileName === fileName && (v.action === "upload" || v.action === "hide"));

  const errors: string[] = [];
  let deleted = 0;

  for (const version of fileVersions) {
    try {
      await deleteFileVersionFromB2(version.fileId, fileName);
      deleted++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Failed to delete B2 version ${version.fileId}:`, message);
      errors.push(`Failed to delete ${version.fileId}: ${message}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Failed to delete ${errors.length} of ${fileVersions.length} B2 versions for ${fileName}: ${errors.join("; ")}`);
  }

  return { deleted, errors };
}

async function deleteFromS3(s3Key: string): Promise<void> {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Missing AWS credentials: AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set");
  }

  const region = process.env.AWS_S3_REGION || "us-east-1";
  const bucket = process.env.AWS_S3_BUCKET;
  if (!bucket) {
    throw new Error("Missing AWS_S3_BUCKET environment variable");
  }

  const endpoint = process.env.AWS_S3_ENDPOINT || `https://s3.${region}.amazonaws.com`;
  const host = endpoint.includes("amazonaws.com") ? `s3.${region}.amazonaws.com` : new URL(endpoint).host;
  const pathSegments = s3Key.split("/").map((seg) => encodeURIComponent(seg)).join("/");
  const canonicalUri = `/${bucket}/${pathSegments}`;
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const authorization = await getAwsSigV4Signature(secretAccessKey, accessKeyId, region, "s3", host, canonicalUri, "DELETE", amzDate);

  const url = `${endpoint}/${bucket}/${pathSegments}`;

  const response = await fetch(url, {
    method: "DELETE",
    headers: {
      Authorization: authorization,
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      "x-amz-date": amzDate,
    },
  });

  if (!response.ok && response.status !== 404) {
    const body = await response.text();
    throw new Error(`S3 delete failed: ${response.status} ${response.statusText} - ${body}`);
  }
}

export const deleteUploadFromStorage = internalAction({
  args: {
    uploadId: v.string(),
    filename: v.optional(v.string()),
    s3Key: v.optional(v.string()),
    b2FileId: v.optional(v.string()),
    b2UploadId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.runQuery(
      internal.instructorUploads.getUploadByLegacyId,
      { id: args.uploadId }
    );

    if (!upload || upload.status !== "deleting") {
      return;
    }

    const attemptCount = upload.deleteAttemptCount ?? 0;

    try {
        if (args.filename && args.b2FileId) {
          console.log(`Deleting all versions of B2 file: ${args.filename} (versionId: ${args.b2FileId})`);
          const result = await deleteAllVersionsFromB2ByFilename(args.filename);
          console.log(`B2 deletion result: ${result.deleted} versions deleted`);
        } else if (args.filename && args.b2UploadId) {
        // Incomplete multipart upload: abort the multipart session. The object
        // itself does not exist yet, so deleting by key would not clean up the
        // multipart state.
        await abortMultipartUploadFromB2(args.filename, args.b2UploadId);
      } else if (args.filename) {
        await deleteFromB2(args.filename);
      }

      if (args.s3Key) {
        await deleteFromS3(args.s3Key);
      }

      await ctx.runMutation(internal.instructorUploads.deleteUploadRecord, {
        id: args.uploadId,
      });

    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      console.error(`Storage deletion attempt ${attemptCount + 1} failed:`, errorMessage);

      await ctx.runMutation(internal.instructorUploads.recordDeleteFailure, {
        id: args.uploadId,
        error: errorMessage,
        attemptCount: attemptCount + 1,
      });

      if (attemptCount + 1 >= 3) {
        await ctx.runAction(internal.instructorUploads.sendDeleteFailureAlert, {
          uploadId: args.uploadId,
          filename: args.filename ?? undefined,
          s3Key: args.s3Key ?? undefined,
          b2FileId: args.b2FileId ?? undefined,
          b2UploadId: args.b2UploadId ?? undefined,
          error: errorMessage,
        });
        // Keep the row in "deleting" status so the identifiers (filename,
        // s3Key, b2FileId, b2UploadId) remain available for manual cleanup.
        // The cron only retries rows with deleteAttemptCount < 3, so this
        // record will not be retried automatically.
      } else {
        await ctx.scheduler.runAfter(3600_000, internal.instructorUploads.deleteUploadFromStorage, {
          uploadId: args.uploadId,
          filename: args.filename ?? undefined,
          s3Key: args.s3Key ?? undefined,
          b2FileId: args.b2FileId ?? undefined,
          b2UploadId: args.b2UploadId ?? undefined,
        });
      }
    }
  },
});

export const recordDeleteFailure = internalMutation({
  args: {
    id: v.string(),
    error: v.string(),
    attemptCount: v.number(),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();

    if (!upload) return null;

    await ctx.db.patch(upload._id, {
      deleteAttemptCount: args.attemptCount,
      lastDeleteAttempt: Date.now(),
      errorMessage: args.error,
      updatedAt: Date.now(),
    });
  },
});

export const deleteUploadRecord = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();

    if (!upload) return null;

    await ctx.db.delete(upload._id);
    return { deleted: true };
  },
});

type InstructorUploadStatus =
  | "pending"
  | "uploading"
  | "completed"
  | "archived"
  | "failed"
  | "deleted"
  | "deleting";

const INSTRUCTOR_UPLOAD_STATUSES: readonly InstructorUploadStatus[] = [
  "pending",
  "uploading",
  "completed",
  "archived",
  "failed",
  "deleted",
  "deleting",
];

function narrowStatus(value: string | undefined): InstructorUploadStatus | undefined {
  if (value === undefined) return undefined;
  if ((INSTRUCTOR_UPLOAD_STATUSES as readonly string[]).includes(value)) {
    return value as InstructorUploadStatus;
  }
  return undefined;
}

export const getAllUploads = query({
  args: {
    instructorId: v.optional(v.string()),
    uploadedById: v.optional(v.string()),
    status: v.optional(v.string()),
    search: v.optional(v.string()),
    cursor: v.optional(v.number()),
    limit: v.optional(v.number()),
    // Admin triage filter: only return uploads with no instructor yet.
    // Kept separate from `instructorId` because an omitted
    // `instructorId` already means "no instructor filter".
    unassigned: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 50, 100);
    const instructorId = args.instructorId;
    const uploadedById = args.uploadedById;
    const status = narrowStatus(args.status);

    // PR1: indexed reads for the common (instructor, status) and
    // (uploader, status) pairings. Index chosen so we don't `.collect()`
    // a multi-thousand-row table when a single instructor has only a
    // few hundred uploads.
    // PR1 (review): when both `instructorId` and `status` are supplied,
    // narrow by instructor first (reads only that instructor's rows)
    // then post-filter by status in memory. Same routing for the
    // `uploadedById + status` pair below.
    let allUploads: Doc<"instructorUploads">[];

    if (instructorId && status) {
      allUploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_instructorId_createdAt", (q) =>
          q.eq("instructorId", instructorId)
        )
        .order("desc")
        .collect();
      allUploads = allUploads.filter((u) => u.status === status);
    } else if (instructorId) {
      allUploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_instructorId_createdAt", (q) =>
          q.eq("instructorId", instructorId)
        )
        .order("desc")
        .collect();
    } else if (uploadedById && status) {
      allUploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_uploadedById_createdAt", (q) =>
          q.eq("uploadedById", uploadedById)
        )
        .order("desc")
        .collect();
      allUploads = allUploads.filter((u) => u.status === status);
    } else if (uploadedById) {
      allUploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_uploadedById_createdAt", (q) =>
          q.eq("uploadedById", uploadedById)
        )
        .order("desc")
        .collect();
    } else if (status) {
      allUploads = await ctx.db
        .query("instructorUploads")
        .withIndex("by_status_createdAt", (q) => q.eq("status", status))
        .order("desc")
        .collect();
    } else {
      allUploads = await ctx.db.query("instructorUploads").collect();
    }

    const sorted = allUploads.sort(
      (a, b) => (b.createdAt ?? b._creationTime) - (a.createdAt ?? a._creationTime)
    );

    let filtered = args.unassigned
      ? sorted.filter((u) => u.instructorId === undefined)
      : sorted;
    if (args.status === "deleted") {
      filtered = filtered.filter((u) => u.status === "deleted");
    } else if (args.status !== undefined && args.status !== "all") {
      filtered = filtered.filter((u) => u.status === args.status && u.status !== "deleted");
    }
    // else: no filter, return all uploads (including deleted)

    if (args.search) {
      const searchLower = args.search.toLowerCase();
      filtered = filtered.filter((u) => u.originalName.toLowerCase().includes(searchLower));
    }

    const skipCount = args.cursor ?? 0;
    const paginatedResults = filtered.slice(skipCount, skipCount + limit);
    const hasMore = skipCount + limit < filtered.length;
    const nextCursor = hasMore ? skipCount + limit : null;

    return {
      uploads: paginatedResults,
      nextCursor,
      hasMore,
    };
  },
});

export const getVideoEditorUploads = query({
  args: {
    videoEditorId: v.string(),
    limit: v.optional(v.number()),
    cursor: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(args.limit ?? 50, 100);

    // PR1: ordered indexed read instead of unordered `by_uploadedById`
    // + in-memory filter/sort. The video editor dashboard queries this
    // frequently so the saved sort matters.
    const allUploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_uploadedById_createdAt", (q) =>
        q.eq("uploadedById", args.videoEditorId)
      )
      .order("desc")
      .collect();

    const sorted = allUploads.filter(
      (u) => u.status !== "deleted" && u.status !== "deleting"
    );

    const skipCount = args.cursor ?? 0;
    const paginatedResults = sorted.slice(skipCount, skipCount + limit);
    const hasMore = skipCount + limit < sorted.length;
    const nextCursor = hasMore ? skipCount + limit : null;

    return {
      uploads: paginatedResults,
      nextCursor,
      hasMore,
    };
  },
});

export const getTotalStorageStats = query({
  args: {},
  handler: async (ctx) => {
    const allUploads = await ctx.db.query("instructorUploads").collect();

    let totalFiles = 0;
    let totalBytes = 0;
    let activeBytes = 0;
    let activeFiles = 0;

    for (const upload of allUploads) {
      totalFiles++;
      totalBytes += upload.size;
      if (upload.status !== "deleted" && upload.status !== "deleting") {
        activeFiles++;
        activeBytes += upload.size;
      }
    }

    const instructors = new Set<string>();
    for (const upload of allUploads) {
      if (upload.status !== "deleted" && upload.status !== "deleting") {
        // Unassigned uploads have no instructor to count.
        if (upload.instructorId !== undefined) {
          instructors.add(upload.instructorId);
        }
      }
    }

    return {
      totalFiles,
      totalBytes,
      activeFiles,
      activeBytes,
      instructorCount: instructors.size,
    };
  },
});

/**
 * Sum active usage for one video editor across every instructor they
 * uploaded to. Used by /api/storage-usage for the editor's dashboard so
 * the displayed bytes match what's still in B2 even when open access has
 * been revoked (the per-assignment view in
 * `getVideoEditorAssignmentsWithStorage` would otherwise underreport
 * because specific rows do not cover uploads under a now-revoked open
 * row).
 *
 * Authorization: callers may only read their own usage, unless they are
 * an admin. Without this check the public query would expose any
 * editor's total storage footprint to any signed-in caller.
 *
 * HUC-58: read the denormalized counter. If the row is missing (editor
 * has historical uploads but no counter row yet, i.e. the cron backfill
 * hasn't run for them), self-heal by computing from the uploads table
 * and writing the counter inline. This guarantees the dashboard does
 * not under-report on first deploy, before the hourly cron has caught
 * up.
 */
export const getVideoEditorTotalStorageStats = query({
  args: { videoEditorId: v.string() },
  handler: async (ctx, args) => {
    await requireAdminOrSelfVideoEditor(ctx, args.videoEditorId);

    const counter = await ctx.db
      .query("videoEditorStorageStats")
      .withIndex("by_videoEditorId", (q) =>
        q.eq("videoEditorId", args.videoEditorId)
      )
      .first();

    if (counter) {
      return {
        usedBytes: counter.usedBytes,
        fileCount: counter.fileCount,
        lastUpdatedAt: counter.lastUpdatedAt,
      };
    }

    // Fallback for the gap between deploy and the first cron run:
    // scan the uploads table directly. Queries can issue at most
    // ONE paginated query per function execution, so we use a single
    // `.collect()` (round-26 Greptile P1 #1). The result is bounded
    // by Convex's per-query document-read limit (~32k reads). For
    // editors with more rows than that the fallback under-counts;
    // the hourly cron will produce the correct aggregate on its
    // next pass.
    const rows = await ctx.db
      .query("instructorUploads")
      .withIndex("by_uploadedById", (q) =>
        q.eq("uploadedById", args.videoEditorId)
      )
      .collect();

    let usedBytes = 0;
    let fileCount = 0;
    for (const upload of rows) {
      if (upload.status === "deleted" || upload.status === "deleting") {
        continue;
      }
      usedBytes += upload.size;
      fileCount += 1;
    }
    return {
      usedBytes,
      fileCount,
      lastUpdatedAt: null,
    };
  },
});

export const getInstructorStorageStats = query({
  args: { instructorId: v.string() },
  handler: async (ctx, args) => {
    const uploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();

    let usedBytes = 0;
    let fileCount = 0;

    for (const upload of uploads) {
      if (upload.status !== "deleted" && upload.status !== "deleting") {
        usedBytes += upload.size;
        fileCount++;
      }
    }

    return { usedBytes, fileCount };
  },
});

export const restoreUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();

    if (!upload) return { error: "not_found" };
    await requireDeleteAccess(ctx, upload);

    if (upload.status !== "deleted") {
      return { error: "not_deleted" };
    }

    const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;
    if (upload.deletedAt && Date.now() - upload.deletedAt > sixtyDaysMs) {
      return { error: "grace_period_expired" };
    }

    const previousStatus = upload.status;
    await ctx.db.patch(upload._id, {
      status: "completed",
      deletedAt: undefined,
      updatedAt: Date.now(),
    });

    // HUC-58: deleted → completed re-increments the counter (deleted
    // is not counted, completed is). This handles the case where an
    // admin restores a soft-deleted upload within the grace window.
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "completed",
    });

    return { success: true };
  },
});

export const hardDeleteUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.db
      .query("instructorUploads")
      .withIndex("by_legacyId", (q) => q.eq("legacyId", args.id))
      .first();

    if (!upload) return { error: "not_found" };
    await requireAdminDeleteAccess(ctx);
    const previousStatus = upload.status;

    await ctx.db.patch(upload._id, {
      status: "deleting",
      updatedAt: Date.now(),
    });

    // HUC-58: active → deleting decrements the counter. Idempotent
    // if the row was already in `deleting`.
    await applyCounterDelta(ctx, {
      uploadedById: upload.uploadedById,
      size: upload.size,
      fromStatus: previousStatus,
      toStatus: "deleting",
    });

    if (!upload.filename && !upload.s3Key && !upload.b2FileId && !upload.b2UploadId) {
      await ctx.db.delete(upload._id);
      return { success: true, status: "deleted" };
    }

    await ctx.scheduler.runAfter(0, internal.instructorUploads.deleteUploadFromStorage, {
      uploadId: args.id,
      filename: upload.filename ?? undefined,
      s3Key: upload.s3Key ?? undefined,
      b2FileId: upload.b2FileId ?? undefined,
      b2UploadId: upload.b2UploadId ?? undefined,
    });

    return { success: true, status: "deleting" };
  },
});

export const sendDeleteFailureAlert = internalAction({
  args: {
    uploadId: v.string(),
    filename: v.optional(v.string()),
    s3Key: v.optional(v.string()),
    b2FileId: v.optional(v.string()),
    b2UploadId: v.optional(v.string()),
    error: v.string(),
  },
  handler: async (ctx, args) => {
    const upload = await ctx.runQuery(
      internal.instructorUploads.getUploadByLegacyId,
      { id: args.uploadId }
    );

    let instructorInfo = { name: "Unknown", email: "unknown" };

    if (upload?.instructorId) {
      const user = await ctx.runQuery(
        internal.users.getUserByClerkId,
        { userId: upload.instructorId }
      );
      if (user) {
        const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email;
        instructorInfo = { name: fullName, email: user.email ?? "unknown" };
      }
    }

    const adminEmail = process.env.ADMIN_ALERT_EMAIL ?? "huckleberryartinc@gmail.com";
    const fromAddress = env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM ?? "Huckleberry Drive <alerts@huckleberry.art>";

    const { Resend } = await import("resend");
    const resend = new Resend(process.env.RESEND_API_KEY);

    const { error: sendError } = await resend.emails.send({
      from: fromAddress,
      to: [adminEmail],
      subject: `⚠️ File Deletion Failed After Retries: ${instructorInfo.name}`,
      headers: { "X-Email-Kind": "transactional" },
      html: `
        <h2>File Deletion Alert</h2>
        <p>An upload deletion failed after 3 retry attempts and required manual cleanup.</p>

        <h3>Details</h3>
        <ul>
          <li><strong>Instructor:</strong> ${instructorInfo.name} (${instructorInfo.email})</li>
          <li><strong>Upload ID:</strong> ${args.uploadId}</li>
          <li><strong>B2 Key:</strong> ${args.filename ?? "N/A"}</li>
          <li><strong>B2 File ID:</strong> ${args.b2FileId ?? "N/A"}</li>
          <li><strong>B2 Upload ID:</strong> ${args.b2UploadId ?? "N/A"}</li>
          <li><strong>S3 Key:</strong> ${args.s3Key ?? "N/A"}</li>
          <li><strong>Last Error:</strong> ${args.error}</li>
        </ul>

        <p>The Convex record has been deleted. Please verify storage cleanup manually if needed.</p>

        <hr>
        <p style="color: #666; font-size: 12px;">
          This is an automated alert from Huckleberry Drive storage system.
        </p>
      `,
      text: `
File Deletion Alert

An upload deletion failed after 3 retry attempts.

Instructor: ${instructorInfo.name} (${instructorInfo.email})
Upload ID: ${args.uploadId}
B2 Key: ${args.filename ?? "N/A"}
B2 File ID: ${args.b2FileId ?? "N/A"}
B2 Upload ID: ${args.b2UploadId ?? "N/A"}
S3 Key: ${args.s3Key ?? "N/A"}
Last Error: ${args.error}

The Convex record has been deleted. Please verify storage cleanup manually if needed.
      `,
    });

    if (sendError) {
      console.error("Failed to send deletion failure email:", sendError);
    }
  },
});

export const getSoftDeletedFiles = internalQuery({
  args: {},
  handler: async (ctx) => {
    const allUploads = await ctx.db.query("instructorUploads").collect();
    return allUploads.filter((u) => u.status === "deleted");
  },
});

export const getExpiredSoftDeletions = query({
  args: {},
  handler: async (ctx) => {
    // PR1: use `by_status_createdAt` to narrow the scan to deleted
    // rows only. The 60-day window is applied in memory because the
    // index orders by `createdAt`, not `deletedAt`; this keeps the
    // existing semantics without needing a new index. Admin-triggered,
    // so the in-memory filter on a smaller candidate set is acceptable.
    const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    const deletedRows = await ctx.db
      .query("instructorUploads")
      .withIndex("by_status_createdAt", (q) => q.eq("status", "deleted"))
      .collect();

    return deletedRows
      .filter((u) => u.deletedAt !== undefined && now - u.deletedAt > sixtyDaysMs)
      .map((u) => ({
        id: u.legacyId ?? u._id,
        _id: u._id,
        filename: u.filename,
        s3Key: u.s3Key,
        originalName: u.originalName,
        deletedAt: u.deletedAt,
        instructorId: u.instructorId,
        size: u.size,
      }));
  },
});

export const cleanupExpiredSoftDelete = action({
  args: { uploadId: v.string() },
  handler: async (ctx, args) => {
    const upload = await ctx.runQuery(
      internal.instructorUploads.getUploadByLegacyId,
      { id: args.uploadId }
    );

    if (!upload || upload.status !== "deleted") {
      return { success: false, error: "not_found_or_not_deleted" };
    }

    const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;
    if (upload.deletedAt && Date.now() - upload.deletedAt < sixtyDaysMs) {
      return { success: false, error: "grace_period_not_expired" };
    }

    try {
      if (upload.filename && upload.b2FileId) {
        // Completed B2 upload: delete all versions by filename and file ID.
        const result = await deleteAllVersionsFromB2ByFilename(upload.filename);
        console.log(`B2 deletion result: ${result.deleted} versions deleted`);
      } else if (upload.filename && upload.b2UploadId) {
        // Incomplete multipart upload: abort the multipart session before the
        // object is attempted to be deleted by key.
        await abortMultipartUploadFromB2(upload.filename, upload.b2UploadId);
      } else if (upload.filename) {
        await deleteFromB2(upload.filename);
      }
      if (upload.s3Key) {
        await deleteFromS3(upload.s3Key);
      }

      await ctx.runMutation(internal.instructorUploads.deleteUploadRecord, {
        id: args.uploadId,
      });

      return { success: true };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Unknown error";
      console.error(`Cleanup failed for ${args.uploadId}:`, errorMessage);
      return { success: false, error: errorMessage };
    }
  },
});

// PR1: batched cleanup action. The storage cleanup route used to
// serially call `cleanupExpiredSoftDelete` for every expired upload,
// which meant N round-trips between the Next.js server and Convex.
// This action processes a list of uploadIds in parallel within a
// single Convex invocation.
export const cleanupExpiredSoftDeletesBatch = action({
  args: {
    uploadIds: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.uploadIds.length === 0) {
      return { results: [] };
    }

    const results = await Promise.all(
      args.uploadIds.map(async (uploadId) => {
        const upload = await ctx.runQuery(
          internal.instructorUploads.getUploadByLegacyId,
          { id: uploadId }
        );

        if (!upload || upload.status !== "deleted") {
          return { uploadId, success: false, error: "not_found_or_not_deleted" as const };
        }

        const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;
        if (upload.deletedAt && Date.now() - upload.deletedAt < sixtyDaysMs) {
          return { uploadId, success: false, error: "grace_period_not_expired" as const };
        }

        try {
          if (upload.filename && upload.b2FileId) {
            // Completed B2 upload: delete all versions by filename and file ID.
            const result = await deleteAllVersionsFromB2ByFilename(upload.filename);
            console.log(`B2 deletion result: ${result.deleted} versions deleted`);
          } else if (upload.filename && upload.b2UploadId) {
            // Incomplete multipart upload: abort the multipart session before the
            // object is attempted to be deleted by key.
            await abortMultipartUploadFromB2(upload.filename, upload.b2UploadId);
          } else if (upload.filename) {
            await deleteFromB2(upload.filename);
          }
          if (upload.s3Key) {
            await deleteFromS3(upload.s3Key);
          }

          await ctx.runMutation(internal.instructorUploads.deleteUploadRecord, {
            id: uploadId,
          });

          return { uploadId, success: true as const };
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : "Unknown error";
          console.error(`Cleanup failed for ${uploadId}:`, errorMessage);
          return { uploadId, success: false as const, error: errorMessage };
        }
      })
    );

    return { results };
  },
});

export const findOrphanedFiles = query({
  args: { b2Keys: v.array(v.string()) },
  handler: async (ctx, args) => {
    if (args.b2Keys.length === 0) return [];

    // PR1: per-key indexed lookup via `by_filename` instead of a full
    // table `.collect()` + Set construction. This scales O(N) instead
    // of O(M+N) where M is the uploads table size and N is the B2
    // listing size; for tenants with thousands of uploads this is a
    // large win.
    const knownKeys = new Set<string>();
    for (const key of args.b2Keys) {
      const upload = await ctx.db
        .query("instructorUploads")
        .withIndex("by_filename", (q) => q.eq("filename", key))
        .first();
      if (upload) knownKeys.add(key);
    }

    return args.b2Keys
      .filter((key) => !knownKeys.has(key))
      .map((key) => ({ key }));
  },
});