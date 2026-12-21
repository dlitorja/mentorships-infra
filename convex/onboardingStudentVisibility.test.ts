/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

// Provided Step 90 test identities. Use synthetic Clerk ids so the tests are
// deterministic and never depend on live production/staging rows.
const TEST_STUDENT_EMAIL = "emliao+teststudent122026@gmail.com";
const TEST_INSTRUCTOR_EMAIL = "norespnse+testinstructor0825workspace@gmail.com";
const STUDENT_CLERK_ID = "user_step90_test_student";
const INSTRUCTOR_CLERK_ID = "user_step90_test_instructor";
const ADMIN_CLERK_ID = "user_step90_test_admin";
const OTHER_STUDENT_EMAIL = "unrelated+student@example.com";
const OTHER_STUDENT_CLERK_ID = "user_step90_other_student";
const OTHER_INSTRUCTOR_EMAIL = "unrelated+instructor@example.com";
const OTHER_INSTRUCTOR_CLERK_ID = "user_step90_other_instructor";

type TestConvex = ReturnType<typeof convexTest>;

async function seedUser(
  t: TestConvex,
  args: {
    userId: string;
    email: string;
    role: "admin" | "student" | "instructor";
    firstName?: string;
    deletedAt?: number;
    hardDeletedAt?: number;
  }
): Promise<Id<"users">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("users", {
      userId: args.userId,
      clerkId: args.userId,
      email: args.email,
      role: args.role,
      firstName: args.firstName,
      ...(args.deletedAt !== undefined ? { deletedAt: args.deletedAt } : {}),
      ...(args.hardDeletedAt !== undefined
        ? { hardDeletedAt: args.hardDeletedAt }
        : {}),
    })
  );
}

async function seedInstructor(
  t: TestConvex,
  args: {
    userId: string;
    email: string;
    name: string;
    slug: string;
  }
): Promise<Id<"instructors">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("instructors", {
      userId: args.userId,
      email: args.email,
      name: args.name,
      slug: args.slug,
      isActive: true,
      isNew: false,
      oneOnOneInventory: 3,
      groupInventory: 0,
      maxActiveStudents: 10,
    })
  );
}

async function seedTestInstructor(t: TestConvex): Promise<Id<"instructors">> {
  await seedUser(t, {
    userId: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
    role: "admin",
  });
  return await seedInstructor(t, {
    userId: INSTRUCTOR_CLERK_ID,
    email: TEST_INSTRUCTOR_EMAIL,
    name: "Test Instructor",
    slug: "test-instructor-step90",
  });
}

async function seedSubmittedQuestionnaire(
  t: TestConvex,
  args: {
    onboardingId: Id<"adminOnboardings">;
    studentClerkId: string;
  }
): Promise<Id<"onboardingQuestionnaireSubmissions">> {
  const now = Date.now();
  return await t.run(async (ctx) =>
    ctx.db.insert("onboardingQuestionnaireSubmissions", {
      onboardingId: args.onboardingId,
      studentClerkId: args.studentClerkId,
      questionnaireVersion: 1,
      status: "submitted",
      answers: [
        {
          questionId: "how_did_you_hear",
          questionText: "",
          answerText: "Friend referral",
        },
      ],
      inspirations: [{ name: "Frida Kahlo" }],
      createdAt: now,
      updatedAt: now,
      submittedAt: now,
    })
  );
}

async function expectStudentSeesWorkspaceAndInstructor(
  t: TestConvex,
  args: {
    studentClerkId: string;
    studentEmail: string;
    workspaceId: Id<"workspaces">;
    sessionPackId: Id<"sessionPacks">;
    instructorId: Id<"instructors">;
    instructorName: string;
  }
): Promise<void> {
  // Mirrors apps/platform/app/workspace/page.tsx (`getUserWorkspaces` +
  // single-workspace redirect).
  const student = t.withIdentity({
    subject: args.studentClerkId,
    email: args.studentEmail,
  });
  const workspaces = await student.query(api.workspaces.getUserWorkspaces, {
    ownerId: args.studentClerkId,
    includeArchived: true,
  });
  expect(workspaces.map((workspace) => workspace._id)).toEqual([
    args.workspaceId,
  ]);

  // Mirrors DashboardContent's `useActiveSessionPacksByUser(user.id)` query.
  const activePacks = await student.query(
    api.sessionPacks.getUserActiveSessionPacks,
    { userId: args.studentClerkId }
  );
  expect(activePacks).toHaveLength(1);
  expect(activePacks[0]._id).toBe(args.sessionPackId);
  expect(activePacks[0].instructorId).toBe(args.instructorId);
  expect(activePacks[0].workspaceId).toBe(args.workspaceId);

  // Mirrors the instructor join rendered by the dashboard / server helpers.
  const dashboard = await student.query(
    api.sessionPacks.getUserSessionPacksWithInstructors,
    { userId: args.studentClerkId }
  );
  expect(dashboard.items).toHaveLength(1);
  expect(dashboard.items[0].instructorId).toBe(args.instructorId);
  expect(dashboard.items[0].instructor?.name).toBe(args.instructorName);
}

async function seedPlaceholderStudentArtifacts(
  t: TestConvex,
  args: {
    instructorId: Id<"instructors">;
    placeholderId: string;
    ownerId?: string;
    email: string;
    now: number;
    label: string;
  }
): Promise<{
  workspaceId: Id<"workspaces">;
  seatReservationId: Id<"seatReservations">;
  sessionPackId: Id<"sessionPacks">;
}> {
  return await t.run(async (ctx) => {
    const ownerId = args.ownerId ?? args.placeholderId;
    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: ownerId,
      instructorId: args.instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: args.now,
      status: "active",
    });
    const seatReservationId = await ctx.db.insert("seatReservations", {
      instructorId: args.instructorId,
      userId: ownerId,
      sessionPackId,
      seatExpiresAt: args.now + 90 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: `${args.email} × Test Instructor (${args.label})`,
      ownerId,
      instructorId: args.instructorId,
      isPublic: false,
      seatReservationId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });
    return { workspaceId, seatReservationId, sessionPackId };
  });
}

test("existing plus-addressed student gets a reviewed onboarding workspace and assigned instructor immediately", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
    firstName: "Test",
  });

  const commit = await t
    .withIdentity({
      subject: ADMIN_CLERK_ID,
      email: "admin-step90@example.com",
    })
    .mutation(api.adminOnboarding.adminOnboardStudent, {
      // Admin typed mixed-case with surrounding whitespace. Normalization
      // must match the stored lowercase account while preserving the `+` tag.
      email: "  EMLIAO+TestStudent122026@Gmail.com  ",
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    });

  expect(commit.perInstructor).toHaveLength(1);
  const onboardingId = commit.onboardingId;
  const pair = commit.perInstructor[0];
  expect(pair.workspaceId).toBeTruthy();
  expect(pair.seatReservationId).toBeTruthy();
  expect(pair.sessionPackId).toBeTruthy();
  const workspaceId = pair.workspaceId as Id<"workspaces">;
  const seatReservationId = pair.seatReservationId as Id<"seatReservations">;
  const sessionPackId = pair.sessionPackId as Id<"sessionPacks">;

  const persisted = await t.run(async (ctx) => {
    const [
      onboarding,
      workspace,
      pack,
      seat,
      placeholderPacks,
      placeholderSeats,
      placeholderWorkspaces,
    ] = await Promise.all([
      ctx.db.get(onboardingId),
      ctx.db.get(workspaceId),
      ctx.db.get(sessionPackId),
      ctx.db.get(seatReservationId),
      ctx.db
        .query("sessionPacks")
        .withIndex("by_userId", (q) =>
          q.eq("userId", `email:${TEST_STUDENT_EMAIL}`)
        )
        .collect(),
      ctx.db
        .query("seatReservations")
        .withIndex("by_userId", (q) =>
          q.eq("userId", `email:${TEST_STUDENT_EMAIL}`)
        )
        .collect(),
      ctx.db
        .query("workspaces")
        .withIndex("by_ownerId", (q) =>
          q.eq("ownerId", `email:${TEST_STUDENT_EMAIL}`)
        )
        .collect(),
    ]);
    return {
      onboarding,
      workspace,
      pack,
      seat,
      placeholderPacks,
      placeholderSeats,
      placeholderWorkspaces,
    };
  });

  expect(persisted.onboarding?.email).toBe(TEST_STUDENT_EMAIL);
  expect(persisted.onboarding?.assignedStudentClerkId).toBe(STUDENT_CLERK_ID);
  expect(persisted.workspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(persisted.workspace?.instructorId).toBe(instructorId);
  expect(persisted.pack?.userId).toBe(STUDENT_CLERK_ID);
  expect(persisted.seat?.userId).toBe(STUDENT_CLERK_ID);
  expect(persisted.placeholderPacks).toHaveLength(0);
  expect(persisted.placeholderSeats).toHaveLength(0);
  expect(persisted.placeholderWorkspaces).toHaveLength(0);

  // Reproduce the reported sequence: student submitted the onboarding form,
  // then the assigned instructor marked it reviewed.
  await seedSubmittedQuestionnaire(t, {
    onboardingId,
    studentClerkId: STUDENT_CLERK_ID,
  });
  const review = await t
    .withIdentity({
      subject: INSTRUCTOR_CLERK_ID,
      email: TEST_INSTRUCTOR_EMAIL,
    })
    .mutation(
      api.onboardingQuestionnaire.markQuestionnaireSubmissionReviewed,
      { onboardingId, reviewed: true }
    );
  expect(review).toEqual({ ok: true, error: null });

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId,
    sessionPackId,
    instructorId,
    instructorName: "Test Instructor",
  });
});

test("legacy mixed-case student row is matched while placeholder user row is ignored", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  await seedUser(t, {
    userId: `email:${TEST_STUDENT_EMAIL}`,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: "Emliao+TestStudent122026@Gmail.com", // legacy unnormalized row
    role: "student",
  });

  const commit = await t
    .withIdentity({
      subject: ADMIN_CLERK_ID,
      email: "admin-step90@example.com",
    })
    .mutation(api.adminOnboarding.adminOnboardStudent, {
      email: "  EMLIAO+TestStudent122026@Gmail.com  ",
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    });

  const pair = commit.perInstructor[0];
  const state = await t.run(async (ctx) => {
    const [row, workspace, pack, seat] = await Promise.all([
      ctx.db.get(commit.onboardingId),
      ctx.db.get(pair.workspaceId as Id<"workspaces">),
      ctx.db.get(pair.sessionPackId as Id<"sessionPacks">),
      ctx.db.get(pair.seatReservationId as Id<"seatReservations">),
    ]);
    return { row, workspace, pack, seat };
  });
  expect(state.row?.assignedStudentClerkId).toBe(STUDENT_CLERK_ID);
  expect(state.workspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(state.pack?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.seat?.userId).toBe(STUDENT_CLERK_ID);

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId: pair.workspaceId as Id<"workspaces">,
    sessionPackId: pair.sessionPackId as Id<"sessionPacks">,
    instructorId,
    instructorName: "Test Instructor",
  });
});

test("renewal reuses active placeholder seat when real account also has older released seat", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;
  const seeded = await t.run(async (ctx) => {
    const oldPackId = await ctx.db.insert("sessionPacks", {
      userId: STUDENT_CLERK_ID,
      instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: now - 200_000,
      status: "depleted",
    });
    const oldReleasedSeatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: STUDENT_CLERK_ID,
      sessionPackId: oldPackId,
      seatExpiresAt: now - 100_000,
      status: "released",
    });
    const activePackId = await ctx.db.insert("sessionPacks", {
      userId: placeholderId,
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: now,
      status: "active",
    });
    const activeSeatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: placeholderId,
      sessionPackId: activePackId,
      seatExpiresAt: now + 90 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    const activeWorkspaceId = await ctx.db.insert("workspaces", {
      name: `${TEST_STUDENT_EMAIL} × Test Instructor`,
      ownerId: placeholderId,
      instructorId,
      isPublic: false,
      seatReservationId: activeSeatId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });
    return {
      oldPackId,
      oldReleasedSeatId,
      activePackId,
      activeSeatId,
      activeWorkspaceId,
    };
  });

  const commit = await t
    .withIdentity({
      subject: ADMIN_CLERK_ID,
      email: "admin-step90@example.com",
    })
    .mutation(api.adminOnboarding.adminOnboardStudent, {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    });

  expect(commit.perInstructor[0].isRenewal).toBe(true);
  expect(commit.perInstructor[0].seatReservationId).toBe(seeded.activeSeatId);
  expect(commit.perInstructor[0].workspaceId).toBe(seeded.activeWorkspaceId);
  expect(commit.perInstructor[0].sessionPackId).toBeUndefined();
  expect(commit.existingWorkspaceIds).toEqual([seeded.activeWorkspaceId]);

  const state = await t.run(async (ctx) => {
    const [workspace, activePack, activeSeat, releasedSeat, placeholderWorkspaces] =
      await Promise.all([
        ctx.db.get(seeded.activeWorkspaceId),
        ctx.db.get(seeded.activePackId),
        ctx.db.get(seeded.activeSeatId),
        ctx.db.get(seeded.oldReleasedSeatId),
        ctx.db
          .query("workspaces")
          .withIndex("by_ownerId", (q) => q.eq("ownerId", placeholderId))
          .collect(),
      ]);
    return { workspace, activePack, activeSeat, releasedSeat, placeholderWorkspaces };
  });
  expect(state.workspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(state.activePack?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.activeSeat?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.releasedSeat?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.placeholderWorkspaces).toHaveLength(0);

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId: seeded.activeWorkspaceId,
    sessionPackId: seeded.activePackId,
    instructorId,
    instructorName: "Test Instructor",
  });
});

test("student account created after admin onboarding commit is linked on self-heal and sees workspace + instructor", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);

  // Admin commits onboarding BEFORE the student has a Clerk/users row. The
  // artifacts start on the guest placeholder identity.
  const commit = await t
    .withIdentity({
      subject: ADMIN_CLERK_ID,
      email: "admin-step90@example.com",
    })
    .mutation(api.adminOnboarding.adminOnboardStudent, {
      email: "EMLIAO+TestStudent122026@Gmail.com",
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    });
  const pair = commit.perInstructor[0];
  const workspaceId = pair.workspaceId as Id<"workspaces">;
  const seatReservationId = pair.seatReservationId as Id<"seatReservations">;
  const sessionPackId = pair.sessionPackId as Id<"sessionPacks">;
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;

  const before = await t.run(async (ctx) => {
    const [onboarding, workspace, pack, seat] = await Promise.all([
      ctx.db.get(commit.onboardingId),
      ctx.db.get(workspaceId),
      ctx.db.get(sessionPackId),
      ctx.db.get(seatReservationId),
    ]);
    return { onboarding, workspace, pack, seat };
  });
  expect(before.onboarding?.assignedStudentClerkId).toBeUndefined();
  expect(before.workspace?.ownerId).toBe(placeholderId);
  expect(before.pack?.userId).toBe(placeholderId);
  expect(before.seat?.userId).toBe(placeholderId);

  // Student account created/synced later (Clerk user.created or first sync).
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });

  // Proxy / ProtectedLayout self-heal calls the claim mutation. Use a
  // mixed-case JWT email to exercise normalization end-to-end.
  const claim = await t
    .withIdentity({
      subject: STUDENT_CLERK_ID,
      email: "EMLIAO+TestStudent122026@Gmail.com",
    })
    .mutation(api.adminOnboarding.claimOnboardingByEmailForCurrentUser, {});
  expect(claim.claimedOnboardingId).toBe(commit.onboardingId);

  const after = await t.run(async (ctx) => {
    const [onboarding, workspace, pack, seat, placeholderPacks, placeholderSeats, placeholderWorkspaces] =
      await Promise.all([
        ctx.db.get(commit.onboardingId),
        ctx.db.get(workspaceId),
        ctx.db.get(sessionPackId),
        ctx.db.get(seatReservationId),
        ctx.db.query("sessionPacks").withIndex("by_userId", (q) => q.eq("userId", placeholderId)).collect(),
        ctx.db.query("seatReservations").withIndex("by_userId", (q) => q.eq("userId", placeholderId)).collect(),
        ctx.db.query("workspaces").withIndex("by_ownerId", (q) => q.eq("ownerId", placeholderId)).collect(),
      ]);
    return { onboarding, workspace, pack, seat, placeholderPacks, placeholderSeats, placeholderWorkspaces };
  });
  expect(after.onboarding?.assignedStudentClerkId).toBe(STUDENT_CLERK_ID);
  expect(after.workspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(after.pack?.userId).toBe(STUDENT_CLERK_ID);
  expect(after.seat?.userId).toBe(STUDENT_CLERK_ID);
  expect(after.placeholderPacks).toHaveLength(0);
  expect(after.placeholderSeats).toHaveLength(0);
  expect(after.placeholderWorkspaces).toHaveLength(0);

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId,
    sessionPackId,
    instructorId,
    instructorName: "Test Instructor",
  });
});

test("same-account claim self-heals legacy placeholder-owned workspace and is idempotent", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;

  // Legacy state from the bug: onboarding row already claimed by the real
  // student, but the admin-created pack/seat/workspace still point at email:.
  const seeded = await t.run(async (ctx) => {
    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: placeholderId,
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: now,
      status: "active",
    });
    const seatReservationId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: placeholderId,
      sessionPackId,
      seatExpiresAt: now + 90 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: `${TEST_STUDENT_EMAIL} × Test Instructor`,
      ownerId: placeholderId,
      instructorId,
      isPublic: false,
      seatReservationId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });
    const onboardingId = await ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      perInstructor: [
        {
          instructorId,
          workspaceId,
          seatReservationId,
          sessionPackId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [workspaceId],
      assignedStudentClerkId: STUDENT_CLERK_ID,
      timeline: [{ at: now, event: "completed" }],
      createdAt: now,
    });
    return { sessionPackId, seatReservationId, workspaceId, onboardingId };
  });

  const first = await t
    .withIdentity({ subject: STUDENT_CLERK_ID, email: TEST_STUDENT_EMAIL })
    .mutation(api.adminOnboarding.claimOnboardingByEmailForCurrentUser, {});
  expect(first.claimedOnboardingId).toBe(seeded.onboardingId);

  // Second call is a no-op and still returns the same claimed row.
  const second = await t
    .withIdentity({ subject: STUDENT_CLERK_ID, email: TEST_STUDENT_EMAIL })
    .mutation(api.adminOnboarding.claimOnboardingByEmailForCurrentUser, {});
  expect(second.claimedOnboardingId).toBe(seeded.onboardingId);

  const linked = await t.run(async (ctx) => {
    const [workspace, pack, seat] = await Promise.all([
      ctx.db.get(seeded.workspaceId),
      ctx.db.get(seeded.sessionPackId),
      ctx.db.get(seeded.seatReservationId),
    ]);
    return { workspace, pack, seat };
  });
  expect(linked.workspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(linked.pack?.userId).toBe(STUDENT_CLERK_ID);
  expect(linked.seat?.userId).toBe(STUDENT_CLERK_ID);

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId: seeded.workspaceId,
    sessionPackId: seeded.sessionPackId,
    instructorId,
    instructorName: "Test Instructor",
  });
});

test("preview and commit agree on renewal when creating a separate student record", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const existing = await t.run(async (ctx) => {
    const packId = await ctx.db.insert("sessionPacks", {
      userId: STUDENT_CLERK_ID,
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: now,
      status: "active",
    });
    const seatId = await ctx.db.insert("seatReservations", {
      instructorId,
      userId: STUDENT_CLERK_ID,
      sessionPackId: packId,
      seatExpiresAt: now + 90 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: `${TEST_STUDENT_EMAIL} × Test Instructor`,
      ownerId: STUDENT_CLERK_ID,
      instructorId,
      isPublic: false,
      seatReservationId: seatId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });
    return { packId, seatId, workspaceId };
  });

  const admin = t.withIdentity({
    subject: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
  });
  const preview = await admin.query(api.adminOnboarding.previewAdminOnboarding, {
    email: TEST_STUDENT_EMAIL,
    instructors: [{ instructorId, sessionsPerInstructor: 4 }],
    isSeparateStudentRecord: true,
    notes: "Create a separate student record",
  });
  expect(preview.perInstructor[0].isRenewal).toBe(false);
  expect(preview.perInstructor[0].action).toBe("new_workspace");

  const commit = await admin.mutation(api.adminOnboarding.adminOnboardStudent, {
    email: TEST_STUDENT_EMAIL,
    instructors: [{ instructorId, sessionsPerInstructor: 4 }],
    isSeparateStudentRecord: true,
    notes: "Create a separate student record",
    source: "manual",
  });
  expect(commit.perInstructor[0].isRenewal).toBe(false);
  expect(commit.perInstructor[0].workspaceId).not.toBe(existing.workspaceId);

  const state = await t.run(async (ctx) => {
    const [newWorkspace, existingWorkspace, existingSeat] = await Promise.all([
      ctx.db.get(commit.perInstructor[0].workspaceId as Id<"workspaces">),
      ctx.db.get(existing.workspaceId),
      ctx.db.get(existing.seatId),
    ]);
    return { newWorkspace, existingWorkspace, existingSeat };
  });
  expect(state.newWorkspace?.ownerId).toBe(`email:${TEST_STUDENT_EMAIL}`);
  expect(state.existingWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(state.existingSeat?.userId).toBe(STUDENT_CLERK_ID);

  // Self-heal claim by the real account must not move the separate student
  // record's placeholder-owned pack/seat/workspace into the real account.
  await t
    .withIdentity({ subject: STUDENT_CLERK_ID, email: TEST_STUDENT_EMAIL })
    .mutation(api.adminOnboarding.claimOnboardingByEmailForCurrentUser, {});
  const afterClaim = await t.run(async (ctx) => {
    const [separateWorkspace, separatePack, separateSeat, realWorkspaces] =
      await Promise.all([
        ctx.db.get(commit.perInstructor[0].workspaceId as Id<"workspaces">),
        ctx.db.get(commit.perInstructor[0].sessionPackId as Id<"sessionPacks">),
        ctx.db.get(
          commit.perInstructor[0].seatReservationId as Id<"seatReservations">
        ),
        ctx.db
          .query("workspaces")
          .withIndex("by_ownerId", (q) => q.eq("ownerId", STUDENT_CLERK_ID))
          .collect(),
      ]);
    return { separateWorkspace, separatePack, separateSeat, realWorkspaces };
  });
  expect(afterClaim.separateWorkspace?.ownerId).toBe(
    `email:${TEST_STUDENT_EMAIL}`
  );
  expect(afterClaim.separatePack?.userId).toBe(`email:${TEST_STUDENT_EMAIL}`);
  expect(afterClaim.separateSeat?.userId).toBe(`email:${TEST_STUDENT_EMAIL}`);
  expect(afterClaim.realWorkspaces.map((workspace) => workspace._id)).toEqual([
    existing.workspaceId,
  ]);
});

test("linking stays scoped to the email and unrelated students/instructors are not leaked", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const otherInstructorId = await seedInstructor(t, {
    userId: OTHER_INSTRUCTOR_CLERK_ID,
    email: OTHER_INSTRUCTOR_EMAIL,
    name: "Other Instructor",
    slug: "other-instructor-step90",
  });
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  await seedUser(t, {
    userId: OTHER_STUDENT_CLERK_ID,
    email: OTHER_STUDENT_EMAIL,
    role: "student",
  });

  const now = Date.now();
  const otherPlaceholder = `email:${OTHER_STUDENT_EMAIL}`;
  const unrelated = await t.run(async (ctx) => {
    const sessionPackId = await ctx.db.insert("sessionPacks", {
      userId: otherPlaceholder,
      instructorId: otherInstructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: now,
      status: "active",
    });
    const seatReservationId = await ctx.db.insert("seatReservations", {
      instructorId: otherInstructorId,
      userId: otherPlaceholder,
      sessionPackId,
      seatExpiresAt: now + 90 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    const workspaceId = await ctx.db.insert("workspaces", {
      name: "Unrelated Workspace",
      ownerId: otherPlaceholder,
      instructorId: otherInstructorId,
      isPublic: false,
      seatReservationId,
      studentImageCount: 0,
      instructorImageCount: 0,
      type: "mentorship",
    });
    return { sessionPackId, seatReservationId, workspaceId };
  });

  const targetCommit = await t
    .withIdentity({ subject: ADMIN_CLERK_ID, email: "admin-step90@example.com" })
    .mutation(api.adminOnboarding.adminOnboardStudent, {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    });
  const targetPair = targetCommit.perInstructor[0];

  await t
    .withIdentity({ subject: STUDENT_CLERK_ID, email: TEST_STUDENT_EMAIL })
    .mutation(api.adminOnboarding.claimOnboardingByEmailForCurrentUser, {});

  // Target only sees their own workspace, pack, and instructor.
  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId: targetPair.workspaceId as Id<"workspaces">,
    sessionPackId: targetPair.sessionPackId as Id<"sessionPacks">,
    instructorId,
    instructorName: "Test Instructor",
  });

  // Unrelated placeholder rows were not moved to the target account.
  const unrelatedAfter = await t.run(async (ctx) => {
    const [workspace, pack, seat] = await Promise.all([
      ctx.db.get(unrelated.workspaceId),
      ctx.db.get(unrelated.sessionPackId),
      ctx.db.get(unrelated.seatReservationId),
    ]);
    return { workspace, pack, seat };
  });
  expect(unrelatedAfter.workspace?.ownerId).toBe(otherPlaceholder);
  expect(unrelatedAfter.pack?.userId).toBe(otherPlaceholder);
  expect(unrelatedAfter.seat?.userId).toBe(otherPlaceholder);

  // Calling the query with a spoofed ownerId returns nothing (neither target
  // nor unrelated student can read the other's workspace list).
  const targetStudent = t.withIdentity({
    subject: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
  });
  const otherStudent = t.withIdentity({
    subject: OTHER_STUDENT_CLERK_ID,
    email: OTHER_STUDENT_EMAIL,
  });
  expect(
    await targetStudent.query(api.workspaces.getUserWorkspaces, {
      ownerId: OTHER_STUDENT_CLERK_ID,
    })
  ).toEqual([]);
  expect(
    await otherStudent.query(api.workspaces.getUserWorkspaces, {
      ownerId: STUDENT_CLERK_ID,
    })
  ).toEqual([]);
  expect(
    await otherStudent.query(api.workspaces.getUserWorkspaces, {
      ownerId: OTHER_STUDENT_CLERK_ID,
    })
  ).toEqual([]);
});

test("claiming a newer same-email onboarding does not transfer another account's placeholder artifacts", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const otherAccountClerkId = "user_step90_other_same_email_account";
  await seedUser(t, {
    userId: otherAccountClerkId,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;

  const otherArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "older-other-account",
  });
  const targetArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "newer-target-account",
  });

  const seeded = await t.run(async (ctx) => {
    // Older onboarding already assigned to another Clerk account. It records
    // only the workspace id; the linked seat/pack chain must stay protected too.
    const otherOnboardingId = await ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now - 1_000,
      completedAt: now - 1_000,
      perInstructor: [
        {
          instructorId,
          workspaceId: otherArtifacts.workspaceId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [otherArtifacts.workspaceId],
      assignedStudentClerkId: otherAccountClerkId,
      timeline: [{ at: now - 1_000, event: "completed" }],
      createdAt: now - 1_000,
    });
    // Newer unassigned onboarding for the claiming target account.
    const targetOnboardingId = await ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "queued",
      attemptCount: 1,
      lastAttemptAt: now,
      perInstructor: [
        {
          instructorId,
          workspaceId: targetArtifacts.workspaceId,
          seatReservationId: targetArtifacts.seatReservationId,
          sessionPackId: targetArtifacts.sessionPackId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [targetArtifacts.workspaceId],
      timeline: [{ at: now, event: "queued" }],
      createdAt: now,
    });
    const notificationId = await ctx.db.insert("notifications", {
      userId: placeholderId,
      kind: "new_student",
      title: "Shared placeholder notification",
      dedupeKey: "step90-shared-placeholder-notification",
      read: false,
      createdAt: now,
    });
    return { otherOnboardingId, targetOnboardingId, notificationId };
  });

  const student = t.withIdentity({
    subject: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
  });
  const claim = await student.mutation(
    api.adminOnboarding.claimOnboardingByEmailForCurrentUser,
    {}
  );
  expect(claim.claimedOnboardingId).toBe(seeded.targetOnboardingId);

  const readState = async () =>
    await t.run(async (ctx) => {
      const [
        otherOnboarding,
        targetOnboarding,
        otherWorkspace,
        otherPack,
        otherSeat,
        targetWorkspace,
        targetPack,
        targetSeat,
        notification,
      ] = await Promise.all([
        ctx.db.get(seeded.otherOnboardingId),
        ctx.db.get(seeded.targetOnboardingId),
        ctx.db.get(otherArtifacts.workspaceId),
        ctx.db.get(otherArtifacts.sessionPackId),
        ctx.db.get(otherArtifacts.seatReservationId),
        ctx.db.get(targetArtifacts.workspaceId),
        ctx.db.get(targetArtifacts.sessionPackId),
        ctx.db.get(targetArtifacts.seatReservationId),
        ctx.db.get(seeded.notificationId),
      ]);
      return {
        otherOnboarding,
        targetOnboarding,
        otherWorkspace,
        otherPack,
        otherSeat,
        targetWorkspace,
        targetPack,
        targetSeat,
        notification,
      };
    });

  const afterClaim = await readState();
  expect(afterClaim.otherOnboarding?.assignedStudentClerkId).toBe(
    otherAccountClerkId
  );
  expect(afterClaim.targetOnboarding?.assignedStudentClerkId).toBe(
    STUDENT_CLERK_ID
  );
  // The other account's explicit workspace and its linked seat/pack chain
  // remain on the placeholder identity.
  expect(afterClaim.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(afterClaim.otherPack?.userId).toBe(placeholderId);
  expect(afterClaim.otherSeat?.userId).toBe(placeholderId);
  // The target account's own onboarding artifacts link normally.
  expect(afterClaim.targetWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(afterClaim.targetPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(afterClaim.targetSeat?.userId).toBe(STUDENT_CLERK_ID);
  // Notifications cannot be split per account; leave them on the placeholder
  // while another account's onboarding shares this email.
  expect(afterClaim.notification?.userId).toBe(placeholderId);

  await expectStudentSeesWorkspaceAndInstructor(t, {
    studentClerkId: STUDENT_CLERK_ID,
    studentEmail: TEST_STUDENT_EMAIL,
    workspaceId: targetArtifacts.workspaceId,
    sessionPackId: targetArtifacts.sessionPackId,
    instructorId,
    instructorName: "Test Instructor",
  });

  // Idempotent retry links nothing else and still leaves the other account's
  // artifacts untouched.
  const retry = await student.mutation(
    api.adminOnboarding.claimOnboardingByEmailForCurrentUser,
    {}
  );
  expect(retry.claimedOnboardingId).toBe(seeded.targetOnboardingId);
  const afterRetry = await readState();
  expect(afterRetry.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(afterRetry.otherPack?.userId).toBe(placeholderId);
  expect(afterRetry.otherSeat?.userId).toBe(placeholderId);
  expect(afterRetry.targetWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(afterRetry.targetPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(afterRetry.targetSeat?.userId).toBe(STUDENT_CLERK_ID);
  expect(afterRetry.notification?.userId).toBe(placeholderId);
});

test("same-account retry self-heals own placeholder artifacts without moving another account's onboarding", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const otherAccountClerkId = "user_step90_other_retry_account";
  await seedUser(t, {
    userId: otherAccountClerkId,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;

  const otherArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "other-account-retry",
  });
  const ownArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "own-account-retry",
  });

  const seeded = await t.run(async (ctx) => {
    const otherOnboardingId = await ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now - 1_000,
      completedAt: now - 1_000,
      perInstructor: [
        {
          instructorId,
          workspaceId: otherArtifacts.workspaceId,
          seatReservationId: otherArtifacts.seatReservationId,
          sessionPackId: otherArtifacts.sessionPackId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [otherArtifacts.workspaceId],
      assignedStudentClerkId: otherAccountClerkId,
      timeline: [{ at: now - 1_000, event: "completed" }],
      createdAt: now - 1_000,
    });
    // Target account's onboarding is already assigned to them (legacy race
    // where placeholder artifacts were never linked), so the public claim hits
    // the same-account retry self-heal path.
    const ownOnboardingId = await ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now,
      completedAt: now,
      perInstructor: [
        {
          instructorId,
          workspaceId: ownArtifacts.workspaceId,
          seatReservationId: ownArtifacts.seatReservationId,
          sessionPackId: ownArtifacts.sessionPackId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [ownArtifacts.workspaceId],
      assignedStudentClerkId: STUDENT_CLERK_ID,
      timeline: [{ at: now, event: "completed" }],
      createdAt: now,
    });
    return { otherOnboardingId, ownOnboardingId };
  });

  const student = t.withIdentity({
    subject: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
  });
  const first = await student.mutation(
    api.adminOnboarding.claimOnboardingByEmailForCurrentUser,
    {}
  );
  expect(first.claimedOnboardingId).toBe(seeded.ownOnboardingId);

  const readState = async () =>
    await t.run(async (ctx) => {
      const [
        otherOnboarding,
        ownOnboarding,
        otherWorkspace,
        otherPack,
        otherSeat,
        ownWorkspace,
        ownPack,
        ownSeat,
      ] = await Promise.all([
        ctx.db.get(seeded.otherOnboardingId),
        ctx.db.get(seeded.ownOnboardingId),
        ctx.db.get(otherArtifacts.workspaceId),
        ctx.db.get(otherArtifacts.sessionPackId),
        ctx.db.get(otherArtifacts.seatReservationId),
        ctx.db.get(ownArtifacts.workspaceId),
        ctx.db.get(ownArtifacts.sessionPackId),
        ctx.db.get(ownArtifacts.seatReservationId),
      ]);
      return {
        otherOnboarding,
        ownOnboarding,
        otherWorkspace,
        otherPack,
        otherSeat,
        ownWorkspace,
        ownPack,
        ownSeat,
      };
    });

  const afterFirst = await readState();
  expect(afterFirst.otherOnboarding?.assignedStudentClerkId).toBe(
    otherAccountClerkId
  );
  expect(afterFirst.ownOnboarding?.assignedStudentClerkId).toBe(
    STUDENT_CLERK_ID
  );
  expect(afterFirst.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(afterFirst.otherPack?.userId).toBe(placeholderId);
  expect(afterFirst.otherSeat?.userId).toBe(placeholderId);
  expect(afterFirst.ownWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(afterFirst.ownPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(afterFirst.ownSeat?.userId).toBe(STUDENT_CLERK_ID);

  const second = await student.mutation(
    api.adminOnboarding.claimOnboardingByEmailForCurrentUser,
    {}
  );
  expect(second.claimedOnboardingId).toBe(seeded.ownOnboardingId);
  const afterSecond = await readState();
  expect(afterSecond.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(afterSecond.otherPack?.userId).toBe(placeholderId);
  expect(afterSecond.otherSeat?.userId).toBe(placeholderId);
  expect(afterSecond.ownWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(afterSecond.ownPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(afterSecond.ownSeat?.userId).toBe(STUDENT_CLERK_ID);
});

test("deleted and hard-deleted accounts are excluded from existing-student lookup", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const now = Date.now();
  const deletedCases: Array<{
    label: string;
    storedEmail: string;
    submittedEmail: string;
    userId: string;
    deletedAt?: number;
    hardDeletedAt?: number;
  }> = [
    {
      label: "soft-deleted indexed email",
      storedEmail: "deleted-soft@example.com",
      submittedEmail: "deleted-soft@example.com",
      userId: "user_step90_deleted_soft",
      deletedAt: now,
    },
    {
      label: "hard-deleted indexed email",
      storedEmail: "deleted-hard@example.com",
      submittedEmail: "deleted-hard@example.com",
      userId: "user_step90_deleted_hard",
      hardDeletedAt: now,
    },
    {
      label: "soft-deleted mixed-case email only reachable by fallback",
      storedEmail: "Deleted.Mixed@Example.COM",
      submittedEmail: "deleted.mixed@example.com",
      userId: "user_step90_deleted_mixed",
      deletedAt: now,
    },
  ];
  await t.run(async (ctx) => {
    for (const tc of deletedCases) {
      await ctx.db.insert("users", {
        userId: tc.userId,
        clerkId: tc.userId,
        email: tc.storedEmail,
        role: "student",
        ...(tc.deletedAt !== undefined ? { deletedAt: tc.deletedAt } : {}),
        ...(tc.hardDeletedAt !== undefined
          ? { hardDeletedAt: tc.hardDeletedAt }
          : {}),
      });
    }
  });

  const admin = t.withIdentity({
    subject: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
  });
  for (const tc of deletedCases) {
    const preview = await admin.query(
      api.adminOnboarding.previewAdminOnboarding,
      {
        email: tc.submittedEmail,
        instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      }
    );
    expect(preview.existingStudent, tc.label).toBeNull();
    expect(preview.perInstructor[0]?.isRenewal, tc.label).toBe(false);

    const lookup = await admin.query(
      api.adminOnboarding.lookupExistingStudent,
      { email: tc.submittedEmail }
    );
    expect(lookup.exists, tc.label).toBe(false);

    const commit = await admin.mutation(
      api.adminOnboarding.adminOnboardStudent,
      {
        email: tc.submittedEmail,
        instructors: [{ instructorId, sessionsPerInstructor: 4 }],
        source: "manual",
      }
    );
    const pair = commit.perInstructor[0];
    const state = await t.run(async (ctx) => {
      const [onboarding, workspace, pack, seat] = await Promise.all([
        ctx.db.get(commit.onboardingId),
        ctx.db.get(pair.workspaceId as Id<"workspaces">),
        ctx.db.get(pair.sessionPackId as Id<"sessionPacks">),
        ctx.db.get(pair.seatReservationId as Id<"seatReservations">),
      ]);
      return { onboarding, workspace, pack, seat };
    });
    const placeholderId = `email:${tc.submittedEmail.trim().toLowerCase()}`;
    expect(state.onboarding?.assignedStudentClerkId, tc.label).toBeUndefined();
    expect(state.workspace?.ownerId, tc.label).toBe(placeholderId);
    expect(state.pack?.userId, tc.label).toBe(placeholderId);
    expect(state.seat?.userId, tc.label).toBe(placeholderId);
    expect(state.workspace?.ownerId, tc.label).not.toBe(tc.userId);
  }
});

test("mixed-case existing account beyond the 1000-row fallback window is found from original spelling", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const storedEmail = "Step90.MixedCase+Tag@Example.COM";
  const normalizedEmail = "step90.mixedcase+tag@example.com";
  const mixedCaseUserId = "user_step90_mixed_beyond_window";
  await t.run(async (ctx) => {
    for (let index = 0; index < 1001; index += 1) {
      await ctx.db.insert("users", {
        userId: `user_step90_filler_${index}`,
        clerkId: `user_step90_filler_${index}`,
        email: `filler-${index}@example.test`,
        role: "student",
      });
    }
    // Inserted after more than 1,000 rows so the bounded fallback scan cannot
    // reach this row; only the raw-email indexed lookup can find it.
    await ctx.db.insert("users", {
      userId: mixedCaseUserId,
      clerkId: mixedCaseUserId,
      email: storedEmail,
      role: "student",
      firstName: "Beyond",
      lastName: "Window",
    });
  });

  const submittedEmail = "  Step90.MixedCase+Tag@Example.COM  ";
  const admin = t.withIdentity({
    subject: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
  });
  const lookup = await admin.query(
    api.adminOnboarding.lookupExistingStudent,
    { email: submittedEmail }
  );
  expect(lookup.exists).toBe(true);
  expect(lookup.name).toBe("Beyond Window");

  const preview = await admin.query(
    api.adminOnboarding.previewAdminOnboarding,
    {
      email: submittedEmail,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
    }
  );
  expect(preview.email).toBe(normalizedEmail);
  expect(preview.existingStudent?.userId).toBe(mixedCaseUserId);
  expect(preview.perInstructor[0]?.isRenewal).toBe(false);

  const commit = await admin.mutation(
    api.adminOnboarding.adminOnboardStudent,
    {
      email: submittedEmail,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    }
  );
  const pair = commit.perInstructor[0];
  const state = await t.run(async (ctx) => {
    const [onboarding, workspace, pack, seat] = await Promise.all([
      ctx.db.get(commit.onboardingId),
      ctx.db.get(pair.workspaceId as Id<"workspaces">),
      ctx.db.get(pair.sessionPackId as Id<"sessionPacks">),
      ctx.db.get(pair.seatReservationId as Id<"seatReservations">),
    ]);
    return { onboarding, workspace, pack, seat };
  });
  expect(state.onboarding?.assignedStudentClerkId).toBe(mixedCaseUserId);
  expect(state.workspace?.ownerId).toBe(mixedCaseUserId);
  expect(state.pack?.userId).toBe(mixedCaseUserId);
  expect(state.seat?.userId).toBe(mixedCaseUserId);
});

test("renewal detection ignores another account's protected placeholder seat in preview, commit, and purchase credit", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const otherAccountClerkId = "user_step90_followup_other_learner";
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;
  const otherArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "protected-other-learner",
  });
  const targetArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    ownerId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "target-own-seat",
  });
  const otherOnboardingId = await t.run(async (ctx) =>
    ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now - 1_000,
      completedAt: now - 1_000,
      perInstructor: [
        {
          instructorId,
          workspaceId: otherArtifacts.workspaceId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [otherArtifacts.workspaceId],
      assignedStudentClerkId: otherAccountClerkId,
      timeline: [{ at: now - 1_000, event: "completed" }],
      createdAt: now - 1_000,
    })
  );

  const admin = t.withIdentity({
    subject: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
  });
  const preview = await admin.query(
    api.adminOnboarding.previewAdminOnboarding,
    {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
    }
  );
  expect(preview.existingStudent?.userId).toBe(STUDENT_CLERK_ID);
  expect(preview.perInstructor[0]).toMatchObject({
    isRenewal: true,
    action: "renewal",
    existingWorkspaceId: targetArtifacts.workspaceId,
  });

  const commit = await admin.mutation(
    api.adminOnboarding.adminOnboardStudent,
    {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    }
  );
  expect(commit.perInstructor[0]).toMatchObject({
    isRenewal: true,
    workspaceId: targetArtifacts.workspaceId,
    seatReservationId: targetArtifacts.seatReservationId,
  });
  expect(commit.perInstructor[0]?.sessionPackId).toBeUndefined();
  expect(commit.existingWorkspaceIds).toEqual([targetArtifacts.workspaceId]);

  const purchase = await t.mutation(
    internal.adminOnboarding.onboardKajabiPurchase,
    {
      email: TEST_STUDENT_EMAIL,
      instructorSlug: "test-instructor-step90",
      sessionsPerInstructor: 4,
      expiresAt: now + 30 * 24 * 60 * 60 * 1000,
      externalPurchaseId: "step90-followup-protected-renewal",
    }
  );
  expect(purchase.isRenewal).toBe(true);

  const state = await t.run(async (ctx) => {
    const [
      otherOnboarding,
      otherWorkspace,
      otherPack,
      otherSeat,
      targetWorkspace,
      targetPack,
      targetSeat,
    ] = await Promise.all([
      ctx.db.get(otherOnboardingId),
      ctx.db.get(otherArtifacts.workspaceId),
      ctx.db.get(otherArtifacts.sessionPackId),
      ctx.db.get(otherArtifacts.seatReservationId),
      ctx.db.get(targetArtifacts.workspaceId),
      ctx.db.get(targetArtifacts.sessionPackId),
      ctx.db.get(targetArtifacts.seatReservationId),
    ]);
    return {
      otherOnboarding,
      otherWorkspace,
      otherPack,
      otherSeat,
      targetWorkspace,
      targetPack,
      targetSeat,
    };
  });
  expect(state.otherOnboarding?.assignedStudentClerkId).toBe(
    otherAccountClerkId
  );
  expect(state.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(state.otherPack?.userId).toBe(placeholderId);
  expect(state.otherPack?.remainingSessions).toBe(4);
  expect(state.otherSeat?.userId).toBe(placeholderId);
  expect(state.targetWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(state.targetPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.targetPack?.remainingSessions).toBe(8);
  expect(state.targetSeat?.userId).toBe(STUDENT_CLERK_ID);
});

test("target with only another account's protected placeholder seat gets fresh own seat and workspace", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedTestInstructor(t);
  const otherAccountClerkId = "user_step90_followup_other_only";
  await seedUser(t, {
    userId: STUDENT_CLERK_ID,
    email: TEST_STUDENT_EMAIL,
    role: "student",
  });
  const now = Date.now();
  const placeholderId = `email:${TEST_STUDENT_EMAIL}`;
  const otherArtifacts = await seedPlaceholderStudentArtifacts(t, {
    instructorId,
    placeholderId,
    email: TEST_STUDENT_EMAIL,
    now,
    label: "protected-only-other",
  });
  const otherOnboardingId = await t.run(async (ctx) =>
    ctx.db.insert("adminOnboardings", {
      email: TEST_STUDENT_EMAIL,
      flowVersion: 1,
      source: "manual",
      submittedByUserId: ADMIN_CLERK_ID,
      status: "completed",
      attemptCount: 1,
      lastAttemptAt: now - 1_000,
      completedAt: now - 1_000,
      perInstructor: [
        {
          instructorId,
          workspaceId: otherArtifacts.workspaceId,
          isRenewal: false,
          sessionsPerInstructor: 4,
        },
      ],
      isSeparateStudentRecord: false,
      existingWorkspaceIds: [otherArtifacts.workspaceId],
      assignedStudentClerkId: otherAccountClerkId,
      timeline: [{ at: now - 1_000, event: "completed" }],
      createdAt: now - 1_000,
    })
  );

  const admin = t.withIdentity({
    subject: ADMIN_CLERK_ID,
    email: "admin-step90@example.com",
  });
  const preview = await admin.query(
    api.adminOnboarding.previewAdminOnboarding,
    {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
    }
  );
  expect(preview.perInstructor[0]).toMatchObject({
    isRenewal: false,
    action: "new_workspace",
  });

  const commit = await admin.mutation(
    api.adminOnboarding.adminOnboardStudent,
    {
      email: TEST_STUDENT_EMAIL,
      instructors: [{ instructorId, sessionsPerInstructor: 4 }],
      source: "manual",
    }
  );
  const pair = commit.perInstructor[0];
  expect(pair?.isRenewal).toBe(false);
  expect(pair?.workspaceId).not.toBe(otherArtifacts.workspaceId);
  expect(pair?.seatReservationId).not.toBe(otherArtifacts.seatReservationId);
  expect(pair?.sessionPackId).toBeTruthy();

  const state = await t.run(async (ctx) => {
    const [
      otherOnboarding,
      otherWorkspace,
      otherPack,
      otherSeat,
      newWorkspace,
      newPack,
      newSeat,
    ] = await Promise.all([
      ctx.db.get(otherOnboardingId),
      ctx.db.get(otherArtifacts.workspaceId),
      ctx.db.get(otherArtifacts.sessionPackId),
      ctx.db.get(otherArtifacts.seatReservationId),
      ctx.db.get(pair?.workspaceId as Id<"workspaces">),
      ctx.db.get(pair?.sessionPackId as Id<"sessionPacks">),
      ctx.db.get(pair?.seatReservationId as Id<"seatReservations">),
    ]);
    return {
      otherOnboarding,
      otherWorkspace,
      otherPack,
      otherSeat,
      newWorkspace,
      newPack,
      newSeat,
    };
  });
  expect(state.otherOnboarding?.assignedStudentClerkId).toBe(
    otherAccountClerkId
  );
  expect(state.otherWorkspace?.ownerId).toBe(placeholderId);
  expect(state.otherPack?.userId).toBe(placeholderId);
  expect(state.otherPack?.remainingSessions).toBe(4);
  expect(state.otherSeat?.userId).toBe(placeholderId);
  expect(state.newWorkspace?.ownerId).toBe(STUDENT_CLERK_ID);
  expect(state.newPack?.userId).toBe(STUDENT_CLERK_ID);
  expect(state.newPack?.remainingSessions).toBe(4);
  expect(state.newSeat?.userId).toBe(STUDENT_CLERK_ID);
});
