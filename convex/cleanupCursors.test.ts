/// <reference types="vite/client" />
import { expect, test } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * The cleanup crons failed with "Failed to parse cursor" because they passed
 * `cursor ?? ""`; Convex pagination treats `null` as the first page and an
 * empty string as a malformed cursor. These call each candidate query with the
 * first-page cursor on an empty table — enough to catch the regression.
 */
test("cleanup candidate queries accept the first-page cursor", async () => {
  const t = convexTest(schema, modules);

  const migrated = await t.query(
    internal.cleanup.postMigrationStorageCleanup.listCleanupCandidates,
    { threshold: Date.now(), limit: 10, cursor: null }
  );
  expect(migrated).toEqual({ rows: [], cursor: null });

  const retention = await t.query(
    internal.cleanup.workspaceB2Retention.listRetentionCandidates,
    { threshold: Date.now(), limit: 10, cursor: null }
  );
  expect(retention).toEqual({ rows: [], cursor: null });

  const orphans = await t.query(
    internal.cleanup.workspaceB2OrphanSweep.listOrphanCandidates,
    { limit: 10, cursor: null }
  );
  expect(orphans).toEqual({ rows: [], cursor: null });
});

import { vi } from "vitest";

test("the B2 cleanup actions stop at the last page", async () => {
  const t = convexTest(schema, modules);
  const workspaceId = await t.run((ctx) =>
    ctx.db.insert("workspaces", {
      name: "Cleanup fixture",
      ownerId: "user_fixture",
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    })
  );

  await t.run(async (ctx) => {
    for (let i = 0; i < 2; i += 1) {
      await ctx.db.insert("fileUploads", {
        uploaderId: "user_fixture",
        workspaceId,
        uploadedAt: 1,
        completedAt: 1,
        b2Key: `retention-${i}`,
      });
      await ctx.db.insert("fileUploads", {
        uploaderId: "user_fixture",
        workspaceId,
        uploadedAt: 1,
        cancelledAt: 1,
        b2Key: `orphan-${i}`,
      });
    }
  });

  global.fetch = vi
    .fn()
    .mockRejectedValue(new Error("no network")) as unknown as typeof fetch;

  const retention = await t.action(
    internal.cleanup.workspaceB2Retention.cleanupExpiredWorkspaceB2Uploads,
    { batchSize: 1 }
  );
  expect(retention.scanned).toBe(2);

  const orphan = await t.action(
    internal.cleanup.workspaceB2OrphanSweep.cleanupOrphanB2Objects,
    { batchSize: 1 }
  );
  expect(orphan.scanned).toBe(2);
});
