/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

type SeedOpts = {
  userId: string;
  email?: string;
  role?: "student" | "instructor" | "admin" | "support";
  deletedAt?: number;
  hardDeletedAt?: number;
  authRevokedAt?: number;
  deletedFromClerkAt?: number;
};

async function seedUser(
  t: ReturnType<typeof convexTest>,
  opts: SeedOpts
): Promise<string> {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("users", {
      userId: opts.userId,
      clerkId: opts.userId,
      email: opts.email ?? `${opts.userId}@example.test`,
      role: opts.role ?? "student",
      ...(opts.deletedAt !== undefined ? { deletedAt: opts.deletedAt } : {}),
      ...(opts.hardDeletedAt !== undefined
        ? { hardDeletedAt: opts.hardDeletedAt }
        : {}),
      ...(opts.authRevokedAt !== undefined
        ? { authRevokedAt: opts.authRevokedAt }
        : {}),
      ...(opts.deletedFromClerkAt !== undefined
        ? { deletedFromClerkAt: opts.deletedFromClerkAt }
        : {}),
    });
  });
}

for (const variant of ["soft", "hard", "revoked"] as const) {
  test(`active-user gate rejects ${variant}-deleted user across users queries`, async () => {
    const t = convexTest(schema, modules);
    const subject = `user_synthetic_${variant}`;
    const email = `synthetic-${variant}@example.test`;
    await seedUser(t, {
      userId: subject,
      email,
      ...(variant === "soft" ? { deletedAt: 1 } : {}),
      ...(variant === "hard" ? { deletedAt: 1, hardDeletedAt: 2 } : {}),
      ...(variant === "revoked" ? { authRevokedAt: 3 } : {}),
    });

    const asUser = t.withIdentity({ subject, email });
    await expect(asUser.query(api.users.getActiveUserGate, {})).resolves.toEqual({
      active: false,
    });
    await expect(asUser.query(api.users.getCurrentUser, {})).resolves.toBeNull();
    await expect(
      asUser.query(api.users.getCurrentUserPublic, { userId: subject })
    ).resolves.toBeNull();
    await expect(
      asUser.query(api.users.getUserByClerkIdPublic, {
        userId: subject,
        sessionId: "not-a-real-id" as never,
      })
    ).rejects.toThrow();
    await expect(
      t.action(api.users.getUserByClerkIdServer, { userId: subject })
    ).resolves.toBeNull();
    await expect(
      asUser.mutation(api.users.setNotificationPreference, {
        key: "recordingReadyEmail",
        value: false,
      })
    ).rejects.toThrow(/Unauthorized/);
  });
}

test("active-user status distinguishes active, deleted, and missing rows", async () => {
  const t = convexTest(schema, modules);
  await seedUser(t, { userId: "user_synthetic_status_active" });
  await seedUser(t, { userId: "user_synthetic_status_deleted", deletedAt: 1 });
  await expect(
    t
      .withIdentity({ subject: "user_synthetic_status_active" })
      .query(api.users.getActiveUserStatus, {})
  ).resolves.toBe("active");
  await expect(
    t
      .withIdentity({ subject: "user_synthetic_status_deleted" })
      .query(api.users.getActiveUserStatus, {})
  ).resolves.toBe("deleted");
  await expect(
    t
      .withIdentity({ subject: "user_synthetic_status_missing" })
      .query(api.users.getActiveUserStatus, {})
  ).resolves.toBe("missing");
});

test("active-user gate accepts active control and allows profile updates", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_synthetic_active_guard";
  const email = "synthetic-active-guard@example.test";
  const id = await seedUser(t, { userId: subject, email });
  const asUser = t.withIdentity({ subject, email });

  await expect(asUser.query(api.users.getActiveUserGate, {})).resolves.toEqual({
    active: true,
  });
  const current = await asUser.query(api.users.getCurrentUser, {});
  expect(current?._id).toBe(id);
  const updated = await asUser.mutation(api.users.updateUser, {
    id,
    firstName: "Active",
  });
  expect(updated?.firstName).toBe("Active");
  const prefs = await asUser.mutation(api.users.setNotificationPreference, {
    key: "recordingReadyEmail",
    value: false,
  });
  expect(prefs.notificationPreferences).toEqual({ recordingReadyEmail: false });
});

test("syncUser refuses no-resurrection for soft/hard/revoked rows and Clerk receipts", async () => {
  const t = convexTest(schema, modules);
  for (const variant of ["soft", "hard", "revoked", "clerk"] as const) {
    const subject = `user_synthetic_sync_${variant}`;
    const email = `synthetic-sync-${variant}@example.test`;
    await seedUser(t, {
      userId: subject,
      email,
      ...(variant === "soft" ? { deletedAt: 10 } : {}),
      ...(variant === "hard" ? { deletedAt: 10, hardDeletedAt: 11 } : {}),
      ...(variant === "revoked" ? { authRevokedAt: 12 } : {}),
      ...(variant === "clerk" ? { deletedFromClerkAt: 13 } : {}),
    });
    if (variant === "clerk") {
      await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
        clerkUserId: subject,
      });
    }
    await expect(
      t.withIdentity({ subject, email }).mutation(api.users.syncUser, {
        firstName: "Resurrect",
      })
    ).rejects.toThrow(/deleted/i);

    const row = await t.run(async (ctx) => {
      return await ctx.db
        .query("users")
        .withIndex("by_userId", (q) => q.eq("userId", subject))
        .first();
    });
    expect(row?.firstName).not.toBe("Resurrect");
    expect(row?.deletedAt ?? row?.authRevokedAt ?? row?.deletedFromClerkAt).toBeDefined();
  }
});

test("syncUser active control still creates a new user row", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_synthetic_new_active";
  const email = "synthetic-new-active@example.test";
  const inserted = await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { firstName: "New" });
  expect(inserted?._id).toBeDefined();
  expect(inserted?.email).toBe(email);
  expect(inserted?.deletedAt).toBeUndefined();
});

test("admin role gates reject deleted/revoked admins and keep active admins", async () => {
  const t = convexTest(schema, modules);
  await seedUser(t, {
    userId: "user_synthetic_admin_active",
    role: "admin",
  });
  await seedUser(t, {
    userId: "user_synthetic_admin_deleted",
    role: "admin",
    deletedAt: 1,
  });
  await seedUser(t, {
    userId: "user_synthetic_admin_revoked",
    role: "admin",
    authRevokedAt: 2,
  });

  await expect(
    t
      .withIdentity({ subject: "user_synthetic_admin_active" })
      .query(api.admin.getMyRole, {})
  ).resolves.toEqual({ role: "admin" });
  await expect(
    t
      .withIdentity({ subject: "user_synthetic_admin_deleted" })
      .query(api.admin.getMyRole, {})
  ).resolves.toEqual({ role: null });
  await expect(
    t
      .withIdentity({ subject: "user_synthetic_admin_revoked" })
      .query(api.admin.getMyRole, {})
  ).resolves.toEqual({ role: null });

  await expect(
    t.query(internal.admin.isAdmin, {
      subject: "user_synthetic_admin_active",
    })
  ).resolves.toBe(true);
  await expect(
    t.query(internal.admin.isAdmin, {
      subject: "user_synthetic_admin_deleted",
    })
  ).resolves.toBe(false);
  await expect(
    t.query(internal.admin.isAdmin, {
      subject: "user_synthetic_admin_revoked",
    })
  ).resolves.toBe(false);
});

test("softDeleteUser/hardDeleteUser revoke auth, cancel both invite tables, deactivate instructor", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_synthetic_admin_actor";
  await seedUser(t, { userId: adminId, role: "admin" });
  const targetId = "user_synthetic_target_delete";
  const targetEmail = "synthetic-target-delete@example.test";
  const targetDocId = await seedUser(t, {
    userId: targetId,
    email: targetEmail,
    role: "instructor",
  });
  const instructorId = await t.run(async (ctx) => {
    const inst = await ctx.db.insert("instructors", {
      userId: targetId,
      email: targetEmail,
      name: "Synthetic Target",
      isActive: true,
    });
    await ctx.db.insert("hdInvitations", {
      email: targetEmail,
      role: "instructor",
      status: "pending",
      invitedByUserId: adminId,
      expiresAt: Date.now() + 60_000,
    });
    await ctx.db.insert("studentInvitations", {
      email: targetEmail,
      instructorId: inst,
      status: "pending",
      expiresAt: Date.now() + 60_000,
    });
    return inst;
  });

  const soft = await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.softDeleteUser, { userId: targetId });
  expect(soft).toMatchObject({
    success: true,
    cancelledHdInvitations: 1,
    cancelledStudentInvitations: 1,
    deactivatedInstructors: 1,
  });

  const afterSoft = await t.run(async (ctx) => ({
    user: await ctx.db.get(targetDocId),
    instructor: await ctx.db.get(instructorId),
    hd: await ctx.db.query("hdInvitations").collect(),
    student: await ctx.db.query("studentInvitations").collect(),
  }));
  expect(afterSoft.user?.authRevokedAt).toBeTypeOf("number");
  expect(afterSoft.instructor?.isActive).toBe(false);
  expect(afterSoft.hd[0]?.status).toBe("cancelled");
  expect(afterSoft.student[0]?.status).toBe("cancelled");

  // Restoring an admin-soft-deleted user clears authRevokedAt.
  await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.restoreUser, { userId: targetId });
  const restoredSnapshot = await t.run(async (ctx) => ({
    user: await ctx.db.get(targetDocId),
    instructor: await ctx.db.get(instructorId),
  }));
  expect(restoredSnapshot.user?.deletedAt).toBeUndefined();
  expect(restoredSnapshot.user?.authRevokedAt).toBeUndefined();
  expect(restoredSnapshot.instructor?.deletedAt).toBeUndefined();
  expect(restoredSnapshot.instructor?.isActive).toBe(true);

  // Hard delete after soft delete re-revokes and keeps invite cancellation.
  await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.softDeleteUser, { userId: targetId });
  const hard = await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.hardDeleteUser, { userId: targetId });
  expect(hard.success).toBe(true);
  const afterHard = await t.run(async (ctx) => await ctx.db.get(targetDocId));
  expect(afterHard?.hardDeletedAt).toBeTypeOf("number");
  expect(afterHard?.authRevokedAt).toBeTypeOf("number");

  // Clerk-deleted user cannot be restored.
  await expect(
    t.withIdentity({ subject: adminId }).mutation(api.users.restoreUser, {
      userId: targetId,
    })
  ).rejects.toThrow(/hard-deleted/i);
});

test("restoreUser refuses a Clerk-deleted user", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_synthetic_admin_restore";
  await seedUser(t, { userId: adminId, role: "admin" });
  const targetId = "user_synthetic_clerk_deleted";
  await seedUser(t, { userId: targetId, deletedAt: 1 });
  await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: targetId,
  });
  await expect(
    t
      .withIdentity({ subject: adminId })
      .mutation(api.users.restoreUser, { userId: targetId })
  ).rejects.toThrow(/Clerk/i);
});


test("restoreUser keeps previously inactive instructors inactive", async () => {
  const t = convexTest(schema, modules);
  const adminId = "user_synthetic_admin_restore_inactive";
  await seedUser(t, { userId: adminId, role: "admin" });
  const targetId = "user_synthetic_inactive_instructor";
  await seedUser(t, { userId: targetId, role: "instructor" });
  const instructorId = await t.run(async (ctx) => {
    return await ctx.db.insert("instructors", {
      userId: targetId,
      email: `${targetId}@example.test`,
      name: "Previously Inactive",
      isActive: false,
    });
  });

  await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.softDeleteUser, { userId: targetId });
  await t
    .withIdentity({ subject: adminId })
    .mutation(api.users.restoreUser, { userId: targetId });

  const instructor = await t.run(async (ctx) => await ctx.db.get(instructorId));
  expect(instructor?.isActive).toBe(false);
  expect(instructor?.deletedAt).toBeUndefined();
});
