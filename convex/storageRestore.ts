import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import type { Id } from "./_generated/dataModel";

/**
 * Manual restore helpers for the Convex Storage → B2 backup.
 *
 * This module is deliberately internal-only. The operator script
 * (`scripts/restore-convex-storage.mjs`) runs it with a Convex deploy
 * key, never from an application runtime.
 *
 * Flow:
 *   1. The script downloads a blob from B2 and verifies its sha256.
 *   2. `generateRestoreUploadUrl` mints a one-shot Convex upload URL.
 *   3. The script POSTs the bytes; Convex returns a new storage id.
 *   4. `applyStorageIdRemap` points every known document/field at the
 *      new id (and rewrites embedded `/api/storage/<id>` URLs).
 *
 * The remap is idempotent: a second call for the same
 * `oldStorageId` finds no remaining references and patches nothing.
 */

function rewriteStorageIdInUrls(
  text: string | undefined,
  oldStorageId: string,
  newStorageId: string
): string | undefined {
  if (!text || !text.includes(`/api/storage/${oldStorageId}`)) return text;
  return text
    .split(`/api/storage/${oldStorageId}`)
    .join(`/api/storage/${newStorageId}`);
}

function replaceArraySlot<T>(
  values: readonly T[] | undefined,
  index: number,
  next: T
): T[] | undefined {
  if (!values) return undefined;
  if (values[index] === next) return undefined;
  const copy = [...values];
  copy[index] = next;
  return copy;
}

interface RemapCounts {
  instructors: number;
  studentResults: number;
  instructorResources: number;
  workspaceMessages: number;
  workspaceImages: number;
  workspaceNoteComments: number;
  workspaceNotes: number;
  fileUploads: number;
  studentOnboardingSubmissions: number;
  studentOnboardingUploadRecords: number;
}

export const generateRestoreUploadUrl = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    return await ctx.storage.generateUploadUrl();
  },
});

/** Used by the drill verifier to confirm the re-uploaded bytes resolve. */
export const getRestoreStorageUrl = internalQuery({
  args: { storageId: v.string() },
  handler: async (ctx, args): Promise<string | null> => {
    return await ctx.storage.getUrl(args.storageId as Id<"_storage">);
  },
});

export const applyStorageIdRemap = internalMutation({
  args: {
    oldStorageId: v.string(),
    newStorageId: v.string(),
    dryRun: v.boolean(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    oldStorageId: string;
    newStorageId: string;
    dryRun: boolean;
    total: number;
    patched: RemapCounts;
  }> => {
    const oldStorageId = args.oldStorageId.trim();
    const newStorageId = args.newStorageId.trim();
    if (!oldStorageId || !newStorageId) {
      throw new Error("oldStorageId and newStorageId are required");
    }
    if (oldStorageId === newStorageId) {
      throw new Error("oldStorageId and newStorageId must differ");
    }

    const counts: RemapCounts = {
      instructors: 0,
      studentResults: 0,
      instructorResources: 0,
      workspaceMessages: 0,
      workspaceImages: 0,
      workspaceNoteComments: 0,
      workspaceNotes: 0,
      fileUploads: 0,
      studentOnboardingSubmissions: 0,
      studentOnboardingUploadRecords: 0,
    };

    // Convex-test ids carry a `_storage` suffix; production ids do not.
    // Stored `/api/storage/<id>` URLs always use the bare id, so normalize
    // only for URL rewriting.
    const oldUrlId = oldStorageId.endsWith("_storage")
      ? oldStorageId.slice(0, -"_storage".length)
      : oldStorageId;
    const newUrlId = newStorageId.endsWith("_storage")
      ? newStorageId.slice(0, -"_storage".length)
      : newStorageId;

    const patchedIds = {
      studentResults: new Set<string>(),
      workspaceMessages: new Set<string>(),
      workspaceImages: new Set<string>(),
      workspaceNoteComments: new Set<string>(),
    };

    const newUrl = await ctx.storage.getUrl(
      newStorageId as Id<"_storage">
    );

    // Instructors: profile image id + URL, portfolio id array + URL array.
    const instructors = await ctx.db.query("instructors").collect();
    for (const instructor of instructors) {
      let changed = false;
      let profileImageStorageId = instructor.profileImageStorageId;
      let profileImageUrl = instructor.profileImageUrl;
      if (instructor.profileImageStorageId === oldStorageId) {
        profileImageStorageId = newStorageId;
        profileImageUrl =
          newUrl ??
          rewriteStorageIdInUrls(
            instructor.profileImageUrl,
            oldUrlId,
            newUrlId
          );
        changed = true;
      } else if (
        instructor.profileImageUrl?.includes(`/api/storage/${oldUrlId}`)
      ) {
        profileImageUrl = rewriteStorageIdInUrls(
          instructor.profileImageUrl,
          oldUrlId,
          newUrlId
        );
        changed = true;
      }

      let portfolioImageStorageIds = instructor.portfolioImageStorageIds;
      let portfolioImages = instructor.portfolioImages;
      instructor.portfolioImageStorageIds?.forEach((storageId, index) => {
        if (storageId !== oldStorageId) return;
        const nextIds = replaceArraySlot(
          portfolioImageStorageIds,
          index,
          newStorageId
        );
        if (nextIds) portfolioImageStorageIds = nextIds;
        if (portfolioImages && index < portfolioImages.length) {
          const nextUrls = replaceArraySlot(
            portfolioImages,
            index,
            newUrl ??
              rewriteStorageIdInUrls(
                portfolioImages[index],
                oldUrlId,
                newUrlId
              ) ??
              portfolioImages[index]
          );
          if (nextUrls) portfolioImages = nextUrls;
        }
        changed = true;
      });
      instructor.portfolioImages?.forEach((url, index) => {
        if (!url.includes(`/api/storage/${oldUrlId}`)) return;
        const nextUrls = replaceArraySlot(
          portfolioImages,
          index,
          rewriteStorageIdInUrls(url, oldUrlId, newUrlId) ?? url
        );
        if (nextUrls) portfolioImages = nextUrls;
        changed = true;
      });

      if (!changed) continue;
      counts.instructors += 1;
      if (!args.dryRun) {
        await ctx.db.patch(instructor._id, {
          ...(profileImageStorageId === instructor.profileImageStorageId
            ? {}
            : { profileImageStorageId }),
          ...(profileImageUrl === instructor.profileImageUrl
            ? {}
            : { profileImageUrl }),
          ...(portfolioImageStorageIds === instructor.portfolioImageStorageIds
            ? {}
            : { portfolioImageStorageIds }),
          ...(portfolioImages === instructor.portfolioImages
            ? {}
            : { portfolioImages }),
        });
      }
    }

    // Student results: result image id + URL.
    const studentResults = await ctx.db.query("studentResults").collect();
    for (const result of studentResults) {
      if (result.imageStorageId !== oldStorageId) continue;
      patchedIds.studentResults.add(result._id);
      counts.studentResults += 1;
      if (!args.dryRun) {
        await ctx.db.patch(result._id, {
          imageStorageId: newStorageId,
          imageUrl:
            newUrl ??
            rewriteStorageIdInUrls(
              result.imageUrl,
              oldUrlId,
              newUrlId
            ) ??
            result.imageUrl,
        });
      }
    }

    // Workspace resources and chat/gallery/note rows. The four legacy
    // tables all have a `by_storageId` index retained for this path.
    const resources = await ctx.db
      .query("instructorResources")
      .withIndex("by_storageId", (q) =>
        q.eq("storageId", oldStorageId as Id<"_storage">)
      )
      .collect();
    for (const resource of resources) {
      counts.instructorResources += 1;
      if (!args.dryRun) {
        await ctx.db.patch(resource._id, {
          storageId: newStorageId as Id<"_storage">,
        });
      }
    }

    const messages = await ctx.db
      .query("workspaceMessages")
      .withIndex("by_storageId", (q) =>
        q.eq("storageId", oldStorageId as Id<"_storage">)
      )
      .collect();
    for (const message of messages) {
      patchedIds.workspaceMessages.add(message._id);
      counts.workspaceMessages += 1;
      if (!args.dryRun) {
        await ctx.db.patch(message._id, {
          storageId: newStorageId as Id<"_storage">,
          content:
            rewriteStorageIdInUrls(
              message.content,
              oldUrlId,
              newUrlId
            ) ?? message.content,
        });
      }
    }

    const images = await ctx.db
      .query("workspaceImages")
      .withIndex("by_storageId", (q) => q.eq("storageId", oldStorageId))
      .collect();
    for (const image of images) {
      patchedIds.workspaceImages.add(image._id);
      counts.workspaceImages += 1;
      if (!args.dryRun) {
        await ctx.db.patch(image._id, {
          storageId: newStorageId,
          imageUrl:
            rewriteStorageIdInUrls(
              image.imageUrl,
              oldUrlId,
              newUrlId
            ) ?? image.imageUrl,
        });
      }
    }

    const comments = await ctx.db
      .query("workspaceNoteComments")
      .withIndex("by_storageId", (q) => q.eq("storageId", oldStorageId))
      .collect();
    for (const comment of comments) {
      patchedIds.workspaceNoteComments.add(comment._id);
      counts.workspaceNoteComments += 1;
      if (!args.dryRun) {
        await ctx.db.patch(comment._id, {
          storageId: newStorageId,
          content:
            rewriteStorageIdInUrls(
              comment.content,
              oldUrlId,
              newUrlId
            ) ?? comment.content,
        });
      }
    }

    // A row can carry only an embedded URL (no storage-id column, or a
    // legacy row whose id field is absent). Patch those too; the sets above
    // skip rows already handled by the id pass.
    const allResults = await ctx.db.query("studentResults").collect();
    for (const result of allResults) {
      if (patchedIds.studentResults.has(result._id)) continue;
      if (!result.imageUrl?.includes(`/api/storage/${oldUrlId}`)) continue;
      counts.studentResults += 1;
      if (!args.dryRun) {
        await ctx.db.patch(result._id, {
          imageUrl:
            rewriteStorageIdInUrls(
              result.imageUrl,
              oldUrlId,
              newUrlId
            ) ?? result.imageUrl,
        });
      }
    }

    const allMessages = await ctx.db.query("workspaceMessages").collect();
    for (const message of allMessages) {
      if (patchedIds.workspaceMessages.has(message._id)) continue;
      if (!message.content.includes(`/api/storage/${oldUrlId}`)) continue;
      counts.workspaceMessages += 1;
      if (!args.dryRun) {
        await ctx.db.patch(message._id, {
          content:
            rewriteStorageIdInUrls(
              message.content,
              oldUrlId,
              newUrlId
            ) ?? message.content,
        });
      }
    }

    const allImages = await ctx.db.query("workspaceImages").collect();
    for (const image of allImages) {
      if (patchedIds.workspaceImages.has(image._id)) continue;
      if (!image.imageUrl.includes(`/api/storage/${oldUrlId}`)) continue;
      counts.workspaceImages += 1;
      if (!args.dryRun) {
        await ctx.db.patch(image._id, {
          imageUrl:
            rewriteStorageIdInUrls(
              image.imageUrl,
              oldUrlId,
              newUrlId
            ) ?? image.imageUrl,
        });
      }
    }

    const allComments = await ctx.db.query("workspaceNoteComments").collect();
    for (const comment of allComments) {
      if (patchedIds.workspaceNoteComments.has(comment._id)) continue;
      if (!comment.content.includes(`/api/storage/${oldUrlId}`)) continue;
      counts.workspaceNoteComments += 1;
      if (!args.dryRun) {
        await ctx.db.patch(comment._id, {
          content:
            rewriteStorageIdInUrls(
              comment.content,
              oldUrlId,
              newUrlId
            ) ?? comment.content,
        });
      }
    }

    // Note bodies can embed a storage URL without owning a storage id
    // column. A full scan is acceptable for a manual restore and keeps
    // those images from pointing at the deleted blob.
    const notes = await ctx.db.query("workspaceNotes").collect();
    for (const note of notes) {
      if (!note.content.includes(`/api/storage/${oldUrlId}`)) continue;
      counts.workspaceNotes += 1;
      if (!args.dryRun) {
        await ctx.db.patch(note._id, {
          content:
            rewriteStorageIdInUrls(
              note.content,
              oldUrlId,
              newUrlId
            ) ?? note.content,
        });
      }
    }

    const uploads = await ctx.db
      .query("fileUploads")
      .withIndex("by_storageId", (q) =>
        q.eq("storageId", oldStorageId as Id<"_storage">)
      )
      .collect();
    for (const upload of uploads) {
      counts.fileUploads += 1;
      if (!args.dryRun) {
        await ctx.db.patch(upload._id, {
          storageId: newStorageId as Id<"_storage">,
        });
      }
    }

    // Onboarding submission images and their short-lived upload ledger.
    const submissions = await ctx.db
      .query("studentOnboardingSubmissions")
      .collect();
    for (const submission of submissions) {
      const index = submission.imageStorageIds?.findIndex(
        (storageId) => storageId === oldStorageId
      );
      if (index === undefined || index < 0) continue;
      counts.studentOnboardingSubmissions += 1;
      if (!args.dryRun) {
        const next = replaceArraySlot(
          submission.imageStorageIds,
          index,
          newStorageId as Id<"_storage">
        );
        if (next) {
          await ctx.db.patch(submission._id, { imageStorageIds: next });
        }
      }
    }

    const uploadRecords = await ctx.db
      .query("studentOnboardingUploadRecords")
      .collect();
    for (const record of uploadRecords) {
      const index = record.storageIds.findIndex(
        (storageId) => storageId === oldStorageId
      );
      if (index < 0) continue;
      counts.studentOnboardingUploadRecords += 1;
      if (!args.dryRun) {
        const next = replaceArraySlot(
          record.storageIds,
          index,
          newStorageId as Id<"_storage">
        );
        if (next) {
          await ctx.db.patch(record._id, { storageIds: next });
        }
      }
    }

    const total = Object.values(counts).reduce(
      (sum, value) => sum + value,
      0
    );
    return {
      oldStorageId,
      newStorageId,
      dryRun: args.dryRun,
      total,
      patched: counts,
    };
  },
});
