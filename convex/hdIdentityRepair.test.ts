/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const EMAIL = "instructor@example.com";
const CANONICAL = "user_canonical_platform";
const DRIVE = "user_drive_clerk";
const STALE = "user_stale_drive";

function row(overrides: Partial<{
  userId: string;
  clerkId: string;
  email: string;
  role: "student" | "instructor" | "admin" | "video_editor";
  deletedAt: number;
  hardDeletedAt: number;
}> = {}) {
  return {
    userId: overrides.userId ?? CANONICAL,
    clerkId: overrides.clerkId ?? overrides.userId ?? CANONICAL,
    email: overrides.email ?? EMAIL,
    role: overrides.role ?? ("instructor" as const),
    ...(overrides.deletedAt !== undefined ? { deletedAt: overrides.deletedAt } : {}),
    ...(overrides.hardDeletedAt !== undefined ? { hardDeletedAt: overrides.hardDeletedAt } : {}),
  };
}

test("linkDriveAccount: links the row and moves drive-reference uploads/assignments", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
    await ctx.db.insert("instructorUploads", {
      instructorId: DRIVE,
      filename: "a.mp4",
      originalName: "a.mp4",
      contentType: "video/mp4",
      size: 10,
      status: "completed",
    });
    await ctx.db.insert("instructorUploads", {
      instructorId: DRIVE,
      filename: "b.mp4",
      originalName: "b.mp4",
      contentType: "video/mp4",
      size: 20,
      status: "completed",
    });
    await ctx.db.insert("instructorUploads", {
      instructorId: CANONICAL,
      filename: "already.mp4",
      originalName: "already.mp4",
      contentType: "video/mp4",
      size: 30,
      status: "completed",
    });
    await ctx.db.insert("videoEditorAssignments", {
      videoEditorId: "user_editor",
      instructorId: DRIVE,
    });
  });

  const result = await t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
    email: EMAIL,
    canonicalUserId: CANONICAL,
    driveClerkUserId: DRIVE,
  });

  expect(result.applied).toBe(true);
  expect(result.plan.uploadsToReassign).toBe(2);
  expect(result.plan.assignmentsToReassign).toBe(1);

  await t.run(async (ctx) => {
    const canonical = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", CANONICAL))
      .first();
    expect(canonical?.clerkId).toBe(DRIVE);

    const driveLookup = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", DRIVE))
      .first();
    expect(driveLookup?._id).toBe(canonical?._id);

    const uploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", CANONICAL))
      .collect();
    expect(uploads).toHaveLength(3);
    const driveUploads = await ctx.db
      .query("instructorUploads")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", DRIVE))
      .collect();
    expect(driveUploads).toHaveLength(0);

    const assignments = await ctx.db
      .query("videoEditorAssignments")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", CANONICAL))
      .collect();
    expect(assignments).toHaveLength(1);

    const audit = await ctx.db
      .query("auditLogs")
      .withIndex("by_action", (q) => q.eq("action", "link_drive_account"))
      .collect();
    expect(audit).toHaveLength(1);
  });
});

test("linkDriveAccount: tombstoned stale row and deleted profile stop shadowing the canonical row", async () => {
  const t = convexTest(schema, modules);

  await t.run(async (ctx) => {
    const canonicalId = await ctx.db.insert("users", row());
    await ctx.db.insert("instructors", {
      userId: CANONICAL,
      name: "Live Profile",
      email: EMAIL,
    });
    await ctx.db.insert("users", row({ userId: STALE, clerkId: STALE, deletedAt: 1 }));
    await ctx.db.insert("instructors", {
      userId: STALE,
      name: "Deleted Profile",
      email: EMAIL,
      deletedAt: 1,
    });
    await ctx.db.insert("instructorUploads", {
      instructorId: STALE,
      filename: "stale.mp4",
      originalName: "stale.mp4",
      contentType: "video/mp4",
      size: 5,
      status: "completed",
    });
    void canonicalId;
  });

  const result = await t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
    email: EMAIL,
    canonicalUserId: CANONICAL,
    // The drive Clerk id is the stale row's id (the platform account was
    // created later under a different Clerk app).
    driveClerkUserId: STALE,
    staleUserId: STALE,
  });
  expect(result.applied).toBe(true);
  expect(result.plan.staleUser?.userId).toBe(STALE);

  await t.run(async (ctx) => {
    const byDrivePrimary = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", STALE))
      .first();
    expect(byDrivePrimary).toBeNull();

    const tombstoned = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", `deleted_${STALE}`))
      .first();
    expect(tombstoned).not.toBeNull();
    expect(tombstoned?.clerkId).toBe(`deleted_${STALE}`);

    const deletedProfile = await ctx.db
      .query("instructors")
      .withIndex("by_userId", (q) => q.eq("userId", `deleted_${STALE}`))
      .first();
    expect(deletedProfile).not.toBeNull();

    const upload = await ctx.db.query("instructorUploads").first();
    expect(upload?.instructorId).toBe(CANONICAL);
  });

  // Idempotent: a second run recognizes the tombstone and does nothing.
  const second = await t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
    email: EMAIL,
    canonicalUserId: CANONICAL,
    driveClerkUserId: STALE,
    staleUserId: STALE,
  });
  expect(second.applied).toBe(true);
  expect(second.plan.staleUser?.alreadyTombstoned).toBe(true);
  expect(second.plan.uploadsToReassign).toBe(0);
});

test("linkDriveAccount: refuses when another live row already owns the drive identity", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
    await ctx.db.insert("users", {
      userId: "user_other",
      clerkId: DRIVE,
      email: "other@example.com",
      role: "instructor",
    });
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
    }),
  ).rejects.toThrow(/already linked to live user/);
});

test("linkDriveAccount: refuses to tombstone a live stale row", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
    await ctx.db.insert("users", row({ userId: STALE, clerkId: STALE }));
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
      staleUserId: STALE,
    }),
  ).rejects.toThrow(/refusing to tombstone a live account/);
});

test("linkDriveAccount: refuses when the canonical email does not match", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: "someone-else@example.com",
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
    }),
  ).rejects.toThrow(/does not match/);
});

test("linkDriveAccount: refuses when an assignment collision already exists", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
    await ctx.db.insert("videoEditorAssignments", {
      videoEditorId: "user_editor",
      instructorId: DRIVE,
    });
    await ctx.db.insert("videoEditorAssignments", {
      videoEditorId: "user_editor",
      instructorId: CANONICAL,
    });
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
    }),
  ).rejects.toThrow(/resolve the collisions first/);
});

test("linkDriveAccount: refuses when a deleted row owns the drive id as its primary userId", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
    // Divergent stale row: primary id is the drive id, secondary points at
    // another deleted account. Tombstoning it is not safe, so refuse.
    await ctx.db.insert("users", {
      userId: DRIVE,
      clerkId: "user_other_deleted",
      email: "someone-else@example.com",
      role: "instructor",
      deletedAt: 1,
    });
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
    }),
  ).rejects.toThrow(/held by deleted user/);
});

test("linkDriveAccount: refuses to replace a different real Clerk link without confirmation", async () => {
  const t = convexTest(schema, modules);
  const thirdPartyLink = "user_third_app";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row({ clerkId: thirdPartyLink }));
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
    }),
  ).rejects.toThrow(/already has a different Clerk link/);

  const appliedResult = await t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
    email: EMAIL,
    canonicalUserId: CANONICAL,
    driveClerkUserId: DRIVE,
    expectedExistingClerkId: thirdPartyLink,
  });
  expect(appliedResult.applied).toBe(true);

  await t.run(async (ctx) => {
    const canonical = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", CANONICAL))
      .first();
    expect(canonical?.clerkId).toBe(DRIVE);
  });
});

test("linkDriveAccount: refuses when expectedExistingClerkId does not match", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row({ clerkId: "user_third_app" }));
  });

  await expect(
    t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
      email: EMAIL,
      canonicalUserId: CANONICAL,
      driveClerkUserId: DRIVE,
      expectedExistingClerkId: "user_wrong_value",
    }),
  ).rejects.toThrow(/does not match current clerkId/);
});

test("linkDriveAccount: dryRun plans without writing", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", row());
  });

  const result = await t.mutation(internal.hdIdentityRepair.linkDriveAccount, {
    email: EMAIL,
    canonicalUserId: CANONICAL,
    driveClerkUserId: DRIVE,
    dryRun: true,
  });
  expect(result.applied).toBe(false);

  await t.run(async (ctx) => {
    const canonical = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", CANONICAL))
      .first();
    expect(canonical?.clerkId).toBe(CANONICAL);
  });
});
