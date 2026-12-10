import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function bareId(storageId: string): string {
  return storageId.endsWith("_storage")
    ? storageId.slice(0, -"_storage".length)
    : storageId;
}

async function storeBlob(
  t: ReturnType<typeof convexTest>,
  content: string
): Promise<Id<"_storage">> {
  return await t.action(async (ctx) =>
    ctx.storage.store(new Blob([content], { type: "image/png" }))
  );
}

describe("applyStorageIdRemap", () => {
  test("dry-run counts without writing, then remaps ids and embedded URLs", async () => {
    const t = convexTest({ schema, modules });
    const oldStorageId = await storeBlob(t, "old-bytes");
    const newStorageId = await storeBlob(t, "new-bytes");
    const oldBase = bareId(oldStorageId);
    const newBase = bareId(newStorageId);
    const oldUrl = `https://prod.convex.cloud/api/storage/${oldBase}`;

    const seeded = await t.run(async (ctx) => {
      const instructorId = await ctx.db.insert("instructors", {
        name: "Test Instructor",
        profileImageStorageId: oldStorageId,
        profileImageUrl: oldUrl,
        portfolioImageStorageIds: [oldStorageId],
        portfolioImages: [oldUrl],
      });
      const workspaceId = await ctx.db.insert("workspaces", {
        name: "Test Workspace",
        ownerId: "student-1",
        instructorId,
        isPublic: false,
        studentImageCount: 0,
        instructorImageCount: 0,
      });
      const noteId = await ctx.db.insert("workspaceNotes", {
        workspaceId,
        title: "Note",
        content: `note ${oldUrl}`,
        createdBy: "student-1",
        updatedAt: Date.now(),
      });
      await ctx.db.insert("workspaceNoteComments", {
        noteId,
        content: `comment ${oldUrl}`,
        createdBy: "student-1",
        createdAt: Date.now(),
        storageId: oldStorageId,
      });
      await ctx.db.insert("workspaceImages", {
        workspaceId,
        imageUrl: oldUrl,
        createdBy: "student-1",
        storageId: oldStorageId,
      });
      await ctx.db.insert("workspaceMessages", {
        workspaceId,
        userId: "student-1",
        content: `message ${oldUrl}`,
        type: "image",
        storageId: oldStorageId,
      });
      await ctx.db.insert("instructorResources", {
        instructorId,
        workspaceId,
        storageId: oldStorageId,
        fileName: "resource.png",
        contentType: "image/png",
        size: 10,
        type: "image",
        createdBy: "student-1",
        createdAt: Date.now(),
      });
      await ctx.db.insert("studentResults", {
        instructorId: "instructor-1",
        imageStorageId: oldStorageId,
        imageUrl: oldUrl,
      });
      await ctx.db.insert("fileUploads", {
        workspaceId,
        uploaderId: "student-1",
        uploadedAt: Date.now(),
        storageId: oldStorageId,
        b2Key: "uploads/old.png",
      });
      const sessionPackId = await ctx.db.insert("sessionPacks", {
        userId: "student-1",
        instructorId,
        totalSessions: 1,
        remainingSessions: 1,
        purchasedAt: Date.now(),
        status: "active",
      });
      await ctx.db.insert("studentOnboardingSubmissions", {
        userId: "student-1",
        instructorId,
        sessionPackId,
        goals: "Learn",
        imageStorageIds: [oldStorageId],
      });
      await ctx.db.insert("studentOnboardingUploadRecords", {
        legacyId: "legacy-1",
        userId: "student-1",
        storageIds: [oldStorageId],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      return { instructorId, noteId };
    });

    const dry = await t.mutation(
      internal.storageRestore.applyStorageIdRemap,
      {
        oldStorageId,
        newStorageId,
        dryRun: true,
      }
    );
    expect(dry.total).toBeGreaterThan(0);
    expect(dry.patched.instructors).toBe(1);
    expect(dry.patched.workspaceNotes).toBe(1);

    const before = await t.run(async (ctx) =>
      ctx.db.get(seeded.instructorId)
    );
    expect(before?.profileImageStorageId).toBe(oldStorageId);

    const applied = await t.mutation(
      internal.storageRestore.applyStorageIdRemap,
      {
        oldStorageId,
        newStorageId,
        dryRun: false,
      }
    );
    expect(applied.total).toBe(dry.total);

    const after = await t.run(async (ctx) => {
      const instructor = await ctx.db.get(seeded.instructorId);
      const note = await ctx.db.get(seeded.noteId);
      return { instructor, note };
    });

    expect(after.instructor?.profileImageStorageId).toBe(newStorageId);
    expect(after.instructor?.portfolioImageStorageIds).toEqual([
      newStorageId,
    ]);
    expect(after.instructor?.profileImageUrl).toBeTruthy();
    expect(after.instructor?.profileImageUrl).not.toContain(oldBase);
    expect(after.instructor?.portfolioImages?.[0]).not.toContain(oldBase);
    expect(after.note?.content).toContain(newBase);
    expect(after.note?.content).not.toContain(oldBase);

    const rows = await t.run(async (ctx) => {
      const resources = await ctx.db.query("instructorResources").collect();
      const messages = await ctx.db.query("workspaceMessages").collect();
      const images = await ctx.db.query("workspaceImages").collect();
      const comments = await ctx.db.query("workspaceNoteComments").collect();
      const results = await ctx.db.query("studentResults").collect();
      const uploads = await ctx.db.query("fileUploads").collect();
      const submissions = await ctx.db
        .query("studentOnboardingSubmissions")
        .collect();
      const uploadRecords = await ctx.db
        .query("studentOnboardingUploadRecords")
        .collect();
      return {
        resources,
        messages,
        images,
        comments,
        results,
        uploads,
        submissions,
        uploadRecords,
      };
    });

    expect(rows.resources[0]?.storageId).toBe(newStorageId);
    expect(rows.messages[0]?.storageId).toBe(newStorageId);
    expect(rows.messages[0]?.content).toContain(newBase);
    expect(rows.images[0]?.storageId).toBe(newStorageId);
    expect(rows.images[0]?.imageUrl).not.toContain(oldBase);
    expect(rows.comments[0]?.storageId).toBe(newStorageId);
    expect(rows.comments[0]?.content).toContain(newBase);
    expect(rows.results[0]?.imageStorageId).toBe(newStorageId);
    expect(rows.results[0]?.imageUrl).not.toContain(oldBase);
    expect(rows.uploads[0]?.storageId).toBe(newStorageId);
    expect(rows.submissions[0]?.imageStorageIds).toEqual([newStorageId]);
    expect(rows.uploadRecords[0]?.storageIds).toEqual([newStorageId]);
  });

  test("is idempotent when the old id is already gone", async () => {
    const t = convexTest({ schema, modules });
    const newStorageId = await storeBlob(t, "new-bytes");
    const result = await t.mutation(
      internal.storageRestore.applyStorageIdRemap,
      {
        oldStorageId: "000000000000000000000000_storage",
        newStorageId,
        dryRun: false,
      }
    );
    expect(result.total).toBe(0);
  });
});
