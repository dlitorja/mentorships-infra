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
