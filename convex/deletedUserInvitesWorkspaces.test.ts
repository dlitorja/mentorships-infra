/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const DELETED_USER = "user_synthetic_invite_deleted";
const ACTIVE_USER = "user_synthetic_invite_active";
const DELETED_EMAIL = "synthetic-invite-deleted@example.test";
const ACTIVE_EMAIL = "synthetic-invite-active@example.test";

async function seedInviteFixture(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const deletedInstructorId = await ctx.db.insert("instructors", {
      userId: DELETED_USER,
      email: DELETED_EMAIL,
      name: "Deleted Instructor",
      isActive: false,
      deletedAt: 1,
    });
    const instructorId = await ctx.db.insert("instructors", {
      userId: "user_synthetic_other_instructor",
      email: "synthetic-other-instructor@example.test",
      name: "Other Instructor",
      isActive: true,
    });
    await ctx.db.insert("users", {
      userId: DELETED_USER,
      clerkId: DELETED_USER,
      email: DELETED_EMAIL,
      role: "student",
      deletedAt: 1,
      authRevokedAt: 1,
    });
    await ctx.db.insert("users", {
      userId: ACTIVE_USER,
      clerkId: ACTIVE_USER,
      email: ACTIVE_EMAIL,
      role: "student",
    });
    const deletedEmailHdInviteId = await ctx.db.insert("hdInvitations", {
      email: DELETED_EMAIL,
      role: "instructor",
      status: "pending",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });
    const activeHdInviteId = await ctx.db.insert("hdInvitations", {
      email: ACTIVE_EMAIL,
      role: "student",
      status: "pending",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });
    const canceledHdInviteId = await ctx.db.insert("hdInvitations", {
      email: "synthetic-cancelled@example.test",
      role: "student",
      status: "cancelled",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });
    const deletedEmailStudentInviteId = await ctx.db.insert(
      "studentInvitations",
      {
        email: DELETED_EMAIL,
        instructorId,
        status: "pending",
        expiresAt: Date.now() + 60_000,
      }
    );
    const activeStudentInviteId = await ctx.db.insert("studentInvitations", {
      email: "synthetic-new-student@example.test",
      instructorId,
      status: "pending",
      expiresAt: Date.now() + 60_000,
    });
    return {
      deletedInstructorId,
      instructorId,
      deletedEmailHdInviteId,
      activeHdInviteId,
      canceledHdInviteId,
      deletedEmailStudentInviteId,
      activeStudentInviteId,
    };
  });
}

test("HD invitation acceptance refuses deleted clerkId, deleted email replacement, and cancelled rows", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedInviteFixture(t);

  // Deleted user already linked to this Clerk id -> refuse (not reuse).
  const deletedByClerk = await t.run(async (ctx) => {
    return await ctx.db.insert("hdInvitations", {
      email: "synthetic-deleted-clerk@example.test",
      role: "instructor",
      status: "pending",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });
  });
  const resDeletedClerk = await t.mutation(
    internal.hdInvitations.markInvitationAccepted,
    { invitationId: deletedByClerk, clerkUserId: DELETED_USER }
  );
  expect(resDeletedClerk).toEqual({
    success: false,
    reason: "deleted_account",
  });

  // Deleted email row must block creating a replacement account.
  const resDeletedEmail = await t.mutation(
    internal.hdInvitations.markInvitationAccepted,
    {
      invitationId: ids.deletedEmailHdInviteId,
      clerkUserId: "user_synthetic_replacement",
    }
  );
  expect(resDeletedEmail).toEqual({
    success: false,
    reason: "deleted_account",
  });

  const resCancelled = await t.mutation(
    internal.hdInvitations.markInvitationAccepted,
    {
      invitationId: ids.canceledHdInviteId,
      clerkUserId: "user_synthetic_cancelled_accept",
    }
  );
  expect(resCancelled).toEqual({
    success: false,
    reason: "invitation_not_pending",
  });

  // Active control accepts successfully.
  const resActive = await t.mutation(
    internal.hdInvitations.markInvitationAccepted,
    {
      invitationId: ids.activeHdInviteId,
      clerkUserId: "user_synthetic_new_active_hd",
    }
  );
  expect(resActive).toMatchObject({ success: true });

  const snapshot = await t.run(async (ctx) => ({
    deletedInvite: await ctx.db.get(ids.deletedEmailHdInviteId),
    canceledInvite: await ctx.db.get(ids.canceledHdInviteId),
    deletedReplacementUsers: await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) =>
        q.eq("clerkId", "user_synthetic_replacement")
      )
      .collect(),
  }));
  expect(snapshot.deletedInvite?.status).toBe("pending");
  expect(snapshot.canceledInvite?.status).toBe("cancelled");
  expect(snapshot.deletedReplacementUsers).toHaveLength(0);
});

test("student invitation acceptance/create refuse deleted accounts and revoked rows", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedInviteFixture(t);
  const adminId = "user_synthetic_support_admin";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: adminId,
      clerkId: adminId,
      email: "synthetic-admin@example.test",
      role: "admin",
    });
  });

  // Deleted email row blocks acceptance.
  const deletedByEmail = await t.mutation(
    internal.studentInvitations.acceptStudentInvitationByIdInternal,
    {
      invitationId: ids.deletedEmailStudentInviteId,
      clerkUserId: "user_synthetic_new_student_replacement",
    }
  );
  expect(deletedByEmail).toEqual({
    accepted: false,
    reason: "deleted_account",
  });

  // Deleted Clerk subject blocks acceptance even if invitation email is new.
  const deletedSubject = await t.mutation(
    internal.studentInvitations.acceptStudentInvitationByIdInternal,
    {
      invitationId: ids.activeStudentInviteId,
      clerkUserId: DELETED_USER,
    }
  );
  expect(deletedSubject).toEqual({
    accepted: false,
    reason: "deleted_account",
  });

  // Creation for a deleted email is refused.
  await expect(
    t.withIdentity({ subject: adminId }).mutation(
      api.studentInvitations.createStudentInvitation,
      {
        email: DELETED_EMAIL,
        instructorId: ids.instructorId,
        expiresAt: Date.now() + 60_000,
      }
    )
  ).rejects.toThrow(/deleted account/i);

  // Cancelled/revoked row cannot be accepted.
  await t.run(async (ctx) => {
    await ctx.db.patch(ids.activeStudentInviteId, {
      status: "cancelled",
      revokedAt: Date.now(),
      revokeReason: "clerk_user_deleted",
    });
  });
  const revoked = await t.mutation(
    internal.studentInvitations.acceptStudentInvitationByIdInternal,
    {
      invitationId: ids.activeStudentInviteId,
      clerkUserId: "user_synthetic_active_student",
    }
  );
  expect(revoked).toEqual({ accepted: false, reason: "non_pending_cancelled" });
});

test("accepted/active student invitation still works for active new signup", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedInviteFixture(t);
  const result = await t.mutation(
    internal.studentInvitations.acceptStudentInvitationByIdInternal,
    {
      invitationId: ids.activeStudentInviteId,
      clerkUserId: "user_synthetic_active_new_student",
    }
  );
  expect(result).toEqual({ accepted: true, previousStatus: "pending" });
});

test("deleted user is denied workspace and session participant access (active control allowed)", async () => {
  const t = convexTest(schema, modules);
  const studentId = "user_synthetic_ws_student";
  const instructorUserId = "user_synthetic_ws_instructor";
  const seed = await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: studentId,
      clerkId: studentId,
      email: "synthetic-ws-student@example.test",
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: instructorUserId,
      clerkId: instructorUserId,
      email: "synthetic-ws-instructor@example.test",
      role: "instructor",
    });
    const instructorId = await ctx.db.insert("instructors", {
      userId: instructorUserId,
      email: "synthetic-ws-instructor@example.test",
      name: "Workspace Instructor",
      isActive: true,
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Synthetic Workspace",
      ownerId: studentId,
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
    const sessionId = await ctx.db.insert("sessions", {
      instructorId,
      studentId,
      workspaceId,
      scheduledAt: Date.now(),
      status: "scheduled",
      recordingConsent: true,
    });
    return { instructorId, workspaceId, sessionId };
  });

  const activeStudent = t.withIdentity({ subject: studentId });
  await expect(
    activeStudent.query(api.workspaces.getWorkspaceById, {
      id: seed.workspaceId,
    })
  ).resolves.toMatchObject({ _id: seed.workspaceId });
  await expect(
    activeStudent.query(api.workspaces.getUserWorkspaceRole, {
      workspaceId: seed.workspaceId,
    })
  ).resolves.toBe("student");
  await expect(
    activeStudent.query(api.workspaces.getUserWorkspaces, {
      ownerId: studentId,
    })
  ).resolves.toHaveLength(1);
  await expect(
    activeStudent.query(api.workspaces.getSessionParticipantForRecording, {
      sessionId: seed.sessionId,
    })
  ).resolves.toMatchObject({ role: "student" });

  // Revoke the student's auth centrally.
  await t.run(async (ctx) => {
    const student = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", studentId))
      .first();
    if (!student) throw new Error("student fixture missing");
    await ctx.db.patch(student._id, {
      deletedAt: Date.now(),
      authRevokedAt: Date.now(),
    });
  });

  await expect(
    activeStudent.query(api.workspaces.getWorkspaceById, {
      id: seed.workspaceId,
    })
  ).resolves.toBeNull();
  await expect(
    activeStudent.query(api.workspaces.getUserWorkspaceRole, {
      workspaceId: seed.workspaceId,
    })
  ).resolves.toBeNull();
  await expect(
    activeStudent.query(api.workspaces.getUserWorkspaces, {
      ownerId: studentId,
    })
  ).resolves.toEqual([]);
  await expect(
    activeStudent.query(api.workspaces.getSessionParticipantForRecording, {
      sessionId: seed.sessionId,
    })
  ).resolves.toBeNull();

  // Deactivated instructor loses instructor workspace/session access.
  await t.run(async (ctx) => {
    await ctx.db.patch(seed.instructorId, {
      isActive: false,
      deletedAt: Date.now(),
    });
  });
  const activeInstructor = t.withIdentity({ subject: instructorUserId });
  await expect(
    activeInstructor.query(api.workspaces.getWorkspaceById, {
      id: seed.workspaceId,
    })
  ).resolves.toBeNull();
  await expect(
    activeInstructor.query(api.workspaces.getSessionParticipantForRecording, {
      sessionId: seed.sessionId,
    })
  ).resolves.toBeNull();
});

test("deletedUserAudit returns aggregate counts only (no identifiers)", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_audit_deleted",
      clerkId: "user_audit_deleted",
      email: "synthetic-audit-deleted@example.test",
      role: "instructor",
      deletedAt: 1,
      authRevokedAt: 1,
    });
    await ctx.db.insert("users", {
      userId: "user_audit_hard",
      clerkId: "user_audit_hard",
      email: "synthetic-audit-hard@example.test",
      role: "admin",
      deletedAt: 2,
      hardDeletedAt: 3,
    });
    await ctx.db.insert("users", {
      userId: "user_audit_active",
      clerkId: "user_audit_active",
      email: "synthetic-audit-active@example.test",
      role: "student",
    });
    const deletedInstructor = await ctx.db.insert("instructors", {
      userId: "user_audit_deleted",
      email: "synthetic-audit-deleted@example.test",
      name: "Deleted Audit Instructor",
      isActive: true,
    });
    await ctx.db.insert("workspaces", {
      name: "Deleted User Workspace",
      ownerId: "user_audit_deleted",
      instructorId: deletedInstructor,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
    await ctx.db.insert("hdInvitations", {
      email: "synthetic-audit-deleted@example.test",
      role: "instructor",
      status: "pending",
      invitedByUserId: "user_audit_active",
      expiresAt: Date.now() + 60_000,
    });
    await ctx.db.insert("studentInvitations", {
      email: "synthetic-audit-deleted@example.test",
      instructorId: deletedInstructor,
      status: "pending",
      expiresAt: Date.now() + 60_000,
    });
  });

  const result = await t.query(
    internal.audit.deletedUserAudit.auditDeletedUsers,
    { limit: 100 }
  );
  expect(result.readOnly).toBe(true);
  expect(result.aggregateOnly).toBe(true);
  expect(result.counts).toMatchObject({
    usersScanned: 3,
    deletedUsers: 2,
    softDeletedUsers: 2,
    hardDeletedUsers: 1,
    deletedAdmins: 1,
    deletedInstructorRoleUsers: 1,
    activeInstructorsLinkedToDeletedUsers: 1,
    pendingHdInvitationsForDeletedUsers: 1,
    pendingStudentInvitationsForDeletedUsers: 1,
    workspacesOwnedByDeletedUsers: 1,
    workspacesWithDeletedInstructor: 1,
  });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("user_audit_deleted");
  expect(serialized).not.toContain("synthetic-audit-deleted@example.test");
});


test("deleting an image uploaded by a deleted user still decrements the original counter", async () => {
  const t = convexTest(schema, modules);
  const studentId = "user_synthetic_deleted_uploader";
  const adminId = "user_synthetic_image_admin";
  const seed = await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: studentId,
      clerkId: studentId,
      email: "synthetic-deleted-uploader@example.test",
      role: "student",
      deletedAt: 1,
      authRevokedAt: 1,
    });
    await ctx.db.insert("users", {
      userId: adminId,
      clerkId: adminId,
      email: "synthetic-image-admin@example.test",
      role: "admin",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Deleted Uploader Workspace",
      ownerId: studentId,
      isPublic: false,
      studentImageCount: 1,
      instructorImageCount: 0,
    });
    const imageId = await ctx.db.insert("workspaceImages", {
      workspaceId,
      imageUrl: "https://example.test/upload.png",
      createdBy: studentId,
    });
    return { workspaceId, imageId };
  });

  await t
    .withIdentity({ subject: adminId })
    .mutation(api.workspaces.deleteWorkspaceImage, { id: seed.imageId });
  const workspace = await t.run(async (ctx) => await ctx.db.get(seed.workspaceId));
  expect(workspace?.studentImageCount).toBe(0);
});
