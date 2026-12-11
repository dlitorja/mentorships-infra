import { convexTest } from "convex-test";
import { describe, expect, test } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

async function storeBlob(
  t: ReturnType<typeof convexTest>,
  content: string
): Promise<Id<"_storage">> {
  return await t.action(async (ctx) =>
    ctx.storage.store(new Blob([content], { type: "image/png" }))
  );
}

describe("Convex Storage inventory", () => {
  test("maps every live reference table and keeps ledger-only blobs orphaned", async () => {
    const t = convexTest({ schema, modules });

    const liveA = await storeBlob(t, "live-a");
    const liveB = await storeBlob(t, "live-b");
    const orphan = await storeBlob(t, "orphan");
    const ledgerOnly = await storeBlob(t, "ledger-only");

    const ids = await t.run(async (ctx) => {
      const instructorId = await ctx.db.insert("instructors", {
        name: "Test Instructor",
        profileImageStorageId: liveA,
        portfolioImageStorageIds: [liveB, liveA],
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
        content: `before https://prod.convex.cloud/api/storage/${liveA} after`,
        createdBy: "student-1",
        updatedAt: Date.now(),
      });
      await ctx.db.insert("workspaceNoteComments", {
        noteId,
        content: `comment https://prod.convex.cloud/api/storage/${liveB}`,
        createdBy: "student-1",
        createdAt: Date.now(),
        storageId: liveB,
      });
      await ctx.db.insert("workspaceImages", {
        workspaceId,
        imageUrl: `https://prod.convex.cloud/api/storage/${liveA}`,
        createdBy: "student-1",
        storageId: liveA,
      });
      await ctx.db.insert("workspaceMessages", {
        workspaceId,
        userId: "student-1",
        content: `message https://prod.convex.cloud/api/storage/${liveB}`,
        type: "image",
        storageId: liveB,
      });
      await ctx.db.insert("instructorResources", {
        instructorId,
        workspaceId,
        storageId: liveA,
        fileName: "resource.png",
        contentType: "image/png",
        size: 10,
        type: "image",
        createdBy: "student-1",
        createdAt: Date.now(),
      });
      await ctx.db.insert("studentResults", {
        instructorId: "instructor-1",
        imageStorageId: liveB,
      });
      await ctx.db.insert("fileUploads", {
        workspaceId,
        uploaderId: "student-1",
        uploadedAt: Date.now(),
        storageId: ledgerOnly,
        b2Key: "uploads/ledger-only.png",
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
        imageStorageIds: [orphan],
      });
      await ctx.db.insert("studentOnboardingUploadRecords", {
        legacyId: "legacy-1",
        userId: "student-1",
        storageIds: [ledgerOnly],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      return { liveA, liveB, orphan, ledgerOnly };
    });

    const inventory = await t.action(
      internal.storageInventory.buildStorageInventory,
      {}
    );

    const byId = new Map(
      inventory.blobs.map((blob) => [blob.storageId, blob])
    );
    const a = byId.get(ids.liveA);
    const b = byId.get(ids.liveB);
    const orphanBlob = byId.get(ids.orphan);
    const ledgerBlob = byId.get(ids.ledgerOnly);

    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(orphanBlob).toBeDefined();
    expect(ledgerBlob).toBeDefined();

    const tablesForA = new Set(a?.references.map((ref) => ref.table));
    expect(tablesForA).toEqual(
      new Set([
        "instructors",
        "workspaceImages",
        "instructorResources",
        "workspaceNotes",
      ])
    );

    const tablesForB = new Set(b?.references.map((ref) => ref.table));
    expect(tablesForB).toEqual(
      new Set([
        "instructors",
        "studentResults",
        "workspaceNoteComments",
        "workspaceMessages",
      ])
    );

    expect(orphanBlob?.references.map((ref) => ref.table)).toEqual([
      "studentOnboardingSubmissions",
    ]);
    expect(ledgerBlob?.references.map((ref) => ref.table).sort()).toEqual([
      "fileUploads",
      "studentOnboardingUploadRecords",
    ]);

    // The array slot is preserved so the restore can patch the right one.
    const portfolioRefs = a?.references.filter(
      (ref) => ref.field === "portfolioImageStorageIds"
    );
    expect(portfolioRefs?.map((ref) => ref.arrayIndex).sort()).toEqual([1]);

    // URL-only references are recorded separately from the id field.
    const noteUrlRef = a?.references.find(
      (ref) => ref.table === "workspaceNotes" && ref.kind === "url"
    );
    expect(noteUrlRef).toBeDefined();
  });
});
