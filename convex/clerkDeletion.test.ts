/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const DELETED_CLERK_ID = "user_synthetic_deleted_0001";
const DELETED_EMAIL = "synthetic-deleted@example.test";
const ACTIVE_CLERK_ID = "user_synthetic_active_0002";
const ACTIVE_EMAIL = "synthetic-active@example.test";

async function seedDeletionFixture(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    const targetUserId = await ctx.db.insert("users", {
      userId: DELETED_CLERK_ID,
      clerkId: DELETED_CLERK_ID,
      email: DELETED_EMAIL,
      role: "instructor",
    });
    const instructorId = await ctx.db.insert("instructors", {
      userId: DELETED_CLERK_ID,
      name: "Synthetic Deleted",
      email: DELETED_EMAIL,
      isActive: true,
    });
    const hdInvitationId = await ctx.db.insert("hdInvitations", {
      email: DELETED_EMAIL,
      role: "instructor",
      status: "pending",
      clerkInvitationId: "inv_synthetic_hd_pending",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });
    const studentInvitationId = await ctx.db.insert("studentInvitations", {
      email: DELETED_EMAIL,
      instructorId,
      status: "pending",
      clerkInvitationId: "inv_synthetic_student_pending",
      expiresAt: Date.now() + 60_000,
    });
    const acceptedHdInvitationId = await ctx.db.insert("hdInvitations", {
      email: DELETED_EMAIL,
      role: "instructor",
      status: "accepted",
      clerkInvitationId: "inv_synthetic_hd_accepted",
      invitedByUserId: "user_synthetic_admin",
      expiresAt: Date.now() + 60_000,
    });

    const activeUserId = await ctx.db.insert("users", {
      userId: ACTIVE_CLERK_ID,
      clerkId: ACTIVE_CLERK_ID,
      email: ACTIVE_EMAIL,
      role: "instructor",
    });
    const activeInstructorId = await ctx.db.insert("instructors", {
      userId: ACTIVE_CLERK_ID,
      name: "Synthetic Active",
      email: ACTIVE_EMAIL,
      isActive: true,
    });
    const activeInvitationId = await ctx.db.insert("studentInvitations", {
      email: ACTIVE_EMAIL,
      instructorId: activeInstructorId,
      status: "pending",
      clerkInvitationId: "inv_synthetic_active_pending",
      expiresAt: Date.now() + 60_000,
    });

    return {
      targetUserId,
      instructorId,
      hdInvitationId,
      studentInvitationId,
      acceptedHdInvitationId,
      activeUserId,
      activeInstructorId,
      activeInvitationId,
    };
  });
}

test("clerk user.deleted: first apply revokes user/instructor/invites and records receipt + audit", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedDeletionFixture(t);

  const result = await t.mutation(
    internal.clerkDeletion.applyClerkUserDeleted,
    {
      clerkUserId: DELETED_CLERK_ID,
      eventId: "evt_synthetic_deleted_1",
      occurredAt: 1_700_000_000_000,
      source: "test",
    }
  );

  expect(result.status).toBe("completed");
  expect(result.noOp).toBe(false);
  expect(result.needsRevocation).toBe(true);
  expect(result.linkedUserCount).toBe(1);
  expect(result.deactivatedInstructorCount).toBe(1);
  expect(result.cancelledHdInvitationCount).toBe(1);
  expect(result.cancelledStudentInvitationCount).toBe(1);
  expect(result.revocationTarget?.clerkUserId).toBe(DELETED_CLERK_ID);
  expect(result.revocationTarget?.invitationIds.sort()).toEqual(
    ["inv_synthetic_hd_pending", "inv_synthetic_student_pending"].sort()
  );

  const snapshot = await t.run(async (ctx) => {
    const user = await ctx.db.get(ids.targetUserId);
    const instructor = await ctx.db.get(ids.instructorId);
    const hdInv = await ctx.db.get(ids.hdInvitationId);
    const studentInv = await ctx.db.get(ids.studentInvitationId);
    const acceptedHd = await ctx.db.get(ids.acceptedHdInvitationId);
    const activeUser = await ctx.db.get(ids.activeUserId);
    const activeInstructor = await ctx.db.get(ids.activeInstructorId);
    const activeInv = await ctx.db.get(ids.activeInvitationId);
    const receipts = await ctx.db.query("clerkDeletionReceipts").collect();
    const audits = await ctx.db.query("auditLogs").collect();
    return {
      user,
      instructor,
      hdInv,
      studentInv,
      acceptedHd,
      activeUser,
      activeInstructor,
      activeInv,
      receipts,
      audits,
    };
  });

  expect(snapshot.user?.deletedAt).toBeTypeOf("number");
  expect(snapshot.user?.authRevokedAt).toBeTypeOf("number");
  expect(snapshot.user?.deletedFromClerkAt).toBeTypeOf("number");
  expect(snapshot.user?.deletionSource).toBe("clerk_user_deleted");
  expect(snapshot.instructor?.isActive).toBe(false);
  expect(snapshot.instructor?.deletedAt).toBeTypeOf("number");
  expect(snapshot.hdInv?.status).toBe("cancelled");
  expect(snapshot.hdInv?.revokedAt).toBeTypeOf("number");
  expect(snapshot.hdInv?.revokeReason).toBe("clerk_user_deleted");
  expect(snapshot.studentInv?.status).toBe("cancelled");
  expect(snapshot.studentInv?.revokeReason).toBe("clerk_user_deleted");
  expect(snapshot.acceptedHd?.status).toBe("accepted");

  // Active control unaffected.
  expect(snapshot.activeUser?.deletedAt).toBeUndefined();
  expect(snapshot.activeUser?.authRevokedAt).toBeUndefined();
  expect(snapshot.activeInstructor?.isActive).toBe(true);
  expect(snapshot.activeInv?.status).toBe("pending");

  expect(snapshot.receipts).toHaveLength(1);
  expect(snapshot.receipts[0]).toMatchObject({
    key: `clerk-user-deleted:${DELETED_CLERK_ID}`,
    status: "completed",
    attempts: 1,
    eventId: "evt_synthetic_deleted_1",
    clerkRevocationStatus: "pending",
    linkedUserCount: 1,
  });
  expect(snapshot.audits).toHaveLength(1);
  expect(snapshot.audits[0]).toMatchObject({
    action: "clerk_user_deleted",
    targetId: DELETED_CLERK_ID,
  });
  // No PII (emails) in audit metadata/details.
  expect(JSON.stringify(snapshot.audits[0])).not.toContain(DELETED_EMAIL);
});

test("clerk user.deleted: replay is a no-op with no duplicate side effects/audit", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedDeletionFixture(t);

  const first = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
    eventId: "evt_replay_first",
  });
  await t.mutation(
    internal.clerkDeletion.recordClerkUserDeletedRevocation,
    {
      clerkUserId: DELETED_CLERK_ID,
      success: true,
      sessionsRevoked: 2,
      invitationsRevoked: 2,
    }
  );

  // Change local state to prove the replay does not re-apply side effects.
  await t.run(async (ctx) => {
    await ctx.db.patch(ids.hdInvitationId, { status: "pending" });
  });

  const second = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
    eventId: "evt_replay_second",
  });

  expect(first.noOp).toBe(false);
  expect(second.status).toBe("completed");
  expect(second.noOp).toBe(true);
  expect(second.needsRevocation).toBe(false);
  expect(second.revocationTarget).toBeNull();

  const snapshot = await t.run(async (ctx) => {
    const hdInv = await ctx.db.get(ids.hdInvitationId);
    const receipts = await ctx.db.query("clerkDeletionReceipts").collect();
    const audits = await ctx.db.query("auditLogs").collect();
    return { hdInv, receipts, audits };
  });
  // Replay did not touch the invitation again.
  expect(snapshot.hdInv?.status).toBe("pending");
  expect(snapshot.receipts).toHaveLength(1);
  expect(snapshot.receipts[0]?.attempts).toBe(2);
  expect(snapshot.receipts[0]?.clerkRevocationStatus).toBe("completed");
  expect(snapshot.receipts[0]?.revokedSessionCount).toBe(2);
  expect(snapshot.receipts[0]?.revokedInvitationCount).toBe(2);
  expect(snapshot.audits).toHaveLength(1);
});

test("clerk user.deleted: failed Clerk revocation is retried without duplicating local effects", async () => {
  const t = convexTest(schema, modules);
  await seedDeletionFixture(t);

  const first = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
  });
  expect(first.needsRevocation).toBe(true);

  await t.mutation(
    internal.clerkDeletion.recordClerkUserDeletedRevocation,
    {
      clerkUserId: DELETED_CLERK_ID,
      success: false,
      error: "clerk_down",
    }
  );

  const retry = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
  });
  expect(retry.status).toBe("completed");
  expect(retry.noOp).toBe(true);
  expect(retry.needsRevocation).toBe(true);
  expect(retry.revocationTarget?.invitationIds).toContain(
    "inv_synthetic_hd_pending"
  );

  await t.mutation(
    internal.clerkDeletion.recordClerkUserDeletedRevocation,
    {
      clerkUserId: DELETED_CLERK_ID,
      success: true,
      sessionsRevoked: 1,
      invitationsRevoked: 2,
    }
  );

  const done = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
  });
  expect(done.noOp).toBe(true);
  expect(done.needsRevocation).toBe(false);

  const snapshot = await t.run(async (ctx) => {
    const receipts = await ctx.db.query("clerkDeletionReceipts").collect();
    const audits = await ctx.db.query("auditLogs").collect();
    return { receipts, audits };
  });
  expect(snapshot.receipts[0]).toMatchObject({
    status: "completed",
    clerkRevocationStatus: "completed",
    revokedSessionCount: 1,
    revokedInvitationCount: 2,
  });
  expect(snapshot.audits).toHaveLength(1);
});

test("clerk user.deleted: repeated revocation results do not mutate completed receipt counts", async () => {
  const t = convexTest(schema, modules);
  await seedDeletionFixture(t);
  await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
  });
  await t.mutation(
    internal.clerkDeletion.recordClerkUserDeletedRevocation,
    {
      clerkUserId: DELETED_CLERK_ID,
      success: true,
      sessionsRevoked: 2,
      invitationsRevoked: 1,
    }
  );
  const second = await t.mutation(
    internal.clerkDeletion.recordClerkUserDeletedRevocation,
    {
      clerkUserId: DELETED_CLERK_ID,
      success: true,
      sessionsRevoked: 5,
      invitationsRevoked: 5,
    }
  );
  expect(second).toMatchObject({
    clerkRevocationStatus: "completed",
    revokedSessionCount: 2,
    revokedInvitationCount: 1,
  });
  const receipt = await t.run(async (ctx) => {
    return await ctx.db.query("clerkDeletionReceipts").first();
  });
  expect(receipt?.revokedSessionCount).toBe(2);
  expect(receipt?.revokedInvitationCount).toBe(1);
});

test("clerk user.deleted: missing linked user records needs_operator_reconciliation (no silent success)", async () => {
  const t = convexTest(schema, modules);
  const unknownId = "user_synthetic_missing_0003";

  const result = await t.mutation(
    internal.clerkDeletion.applyClerkUserDeleted,
    { clerkUserId: unknownId, eventId: "evt_missing" }
  );
  expect(result.status).toBe("needs_operator_reconciliation");
  expect(result.noOp).toBe(false);
  expect(result.error).toMatch(/No linked user record/i);

  const snapshot = await t.run(async (ctx) => {
    const receipts = await ctx.db.query("clerkDeletionReceipts").collect();
    const audits = await ctx.db.query("auditLogs").collect();
    return { receipts, audits };
  });
  expect(snapshot.receipts).toHaveLength(1);
  expect(snapshot.receipts[0]).toMatchObject({
    key: `clerk-user-deleted:${unknownId}`,
    status: "needs_operator_reconciliation",
  });
  expect(snapshot.audits[0]?.action).toBe(
    "clerk_user_deleted_needs_reconciliation"
  );

  // Out-of-order: a later sync for the same Clerk identity must not create a
  // row (or resurrect access) after the deletion receipt exists.
  await expect(
    t
      .withIdentity({
        subject: unknownId,
        email: "synthetic-missing@example.test",
      })
      .mutation(api.users.syncUser, {})
  ).rejects.toThrow(/deleted/i);
});

test("clerk user.deleted: createUser refuses receipt identity (checkout no-recreation)", async () => {
  const t = convexTest(schema, modules);
  const missingId = "user_synthetic_checkout_receipt";
  await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: missingId,
  });
  await expect(
    t.mutation(internal.users.createUser, {
      userId: missingId,
      clerkId: missingId,
      email: "synthetic-checkout@example.test",
      role: "student",
    })
  ).rejects.toThrow(/deleted/i);
  const rows = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", missingId))
      .collect();
  });
  expect(rows).toHaveLength(0);
});

test("clerk user.deleted: failed receipt is retryable and processes once", async () => {
  const t = convexTest(schema, modules);
  const ids = await seedDeletionFixture(t);

  await t.mutation(internal.clerkDeletion.markClerkUserDeletionFailed, {
    clerkUserId: DELETED_CLERK_ID,
    error: "transient_failure",
  });

  const retry = await t.mutation(internal.clerkDeletion.applyClerkUserDeleted, {
    clerkUserId: DELETED_CLERK_ID,
    eventId: "evt_retry_after_failed",
  });
  expect(retry.status).toBe("completed");
  expect(retry.noOp).toBe(false);

  const snapshot = await t.run(async (ctx) => {
    const user = await ctx.db.get(ids.targetUserId);
    const receipts = await ctx.db.query("clerkDeletionReceipts").collect();
    const audits = await ctx.db.query("auditLogs").collect();
    return { user, receipts, audits };
  });
  expect(snapshot.user?.deletedAt).toBeTypeOf("number");
  expect(snapshot.receipts).toHaveLength(1);
  expect(snapshot.receipts[0]).toMatchObject({
    status: "completed",
    attempts: 2,
  });
  expect(snapshot.audits).toHaveLength(1);
});

test("clerk user.deleted HTTP endpoint requires bearer auth and applies idempotently", async () => {
  const t = convexTest(schema, modules);
  await seedDeletionFixture(t);
  process.env.CONVEX_HTTP_KEY = "synthetic-http-key";

  const unauthorized = await t.fetch("/internal/clerk-user-deleted", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clerkUserId: DELETED_CLERK_ID }),
  });
  expect(unauthorized.status).toBe(401);

  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer synthetic-http-key",
  };
  const first = await t.fetch("/internal/clerk-user-deleted", {
    method: "POST",
    headers,
    body: JSON.stringify({
      clerkUserId: DELETED_CLERK_ID,
      eventId: "evt_http_first",
    }),
  });
  expect(first.status).toBe(200);
  const firstBody = await first.json();
  expect(firstBody.status).toBe("completed");
  expect(firstBody.needsRevocation).toBe(true);

  const result = await t.fetch(
    "/internal/clerk-user-deleted/revocation-result",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        clerkUserId: DELETED_CLERK_ID,
        success: true,
        sessionsRevoked: 1,
        invitationsRevoked: 2,
      }),
    }
  );
  expect(result.status).toBe(200);
  expect((await result.json()).clerkRevocationStatus).toBe("completed");

  const replay = await t.fetch("/internal/clerk-user-deleted", {
    method: "POST",
    headers,
    body: JSON.stringify({
      clerkUserId: DELETED_CLERK_ID,
      eventId: "evt_http_replay",
    }),
  });
  expect(replay.status).toBe(200);
  const replayBody = await replay.json();
  expect(replayBody.noOp).toBe(true);
  expect(replayBody.needsRevocation).toBe(false);

  const deletedEmailStatus = await t.fetch("/users/deleted-email-status", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: DELETED_EMAIL }),
  });
  expect(deletedEmailStatus.status).toBe(200);
  expect(await deletedEmailStatus.json()).toEqual({ deleted: true });

  const activeEmailStatus = await t.fetch("/users/deleted-email-status", {
    method: "POST",
    headers,
    body: JSON.stringify({ email: ACTIVE_EMAIL }),
  });
  expect(activeEmailStatus.status).toBe(200);
  expect(await activeEmailStatus.json()).toEqual({ deleted: false });
});
