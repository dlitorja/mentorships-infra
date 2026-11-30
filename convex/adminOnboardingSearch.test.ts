/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

/**
 * Admin onboarding search.
 *
 * The page searches across every status, because a completed checkout
 * onboarding lands in "Completed" rather than "Pending signup". The server used
 * to take `limit / 5` rows per status before applying the search, so a row
 * ranked 11th–50th in its status was unfindable from any tab. These tests pin
 * the wider search window and the student-name match.
 */

async function seedAdmin(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin_search",
      clerkId: "user_admin_search",
      email: "admin@example.com",
      role: "admin",
    });
  });
}

async function seedOnboarding(
  ctx: { db: any },
  args: {
    email: string;
    status: "queued" | "processing" | "completed" | "failed" | "cancelled";
    createdAt: number;
  }
) {
  return await ctx.db.insert("adminOnboardings", {
    email: args.email,
    source: "checkout",
    status: args.status,
    flowVersion: 1,
    attemptCount: 1,
    submittedByUserId: "user_submitter",
    isSeparateStudentRecord: false,
    existingWorkspaceIds: [],
    createdAt: args.createdAt,
    perInstructor: [],
    timeline: [],
  });
}

test("finds a completed submission ranked 11th in its status", async () => {
  const t = convexTest(schema, modules);
  await seedAdmin(t);

  await t.run(async (ctx) => {
    // 60 newer queued rows put the target outside the newest 50 across all
    // statuses, and it is also the 11th newest completed row (the old
    // per-status window was 10). Searching must still find it.
    for (let i = 0; i < 60; i++) {
      await seedOnboarding(ctx, {
        email: `queued-${i}@example.com`,
        status: "queued",
        createdAt: 10_000 + i,
      });
    }
    for (let i = 0; i < 12; i++) {
      await seedOnboarding(ctx, {
        email: i === 10 ? "target-student@example.com" : `completed-${i}@example.com`,
        status: "completed",
        createdAt: 1_000 + i,
      });
    }
  });

  const results = await t
    .withIdentity({ subject: "user_admin_search" })
    .query(api.adminOnboarding.listAdminOnboardings, {
      emailSearch: "target-student@example.com",
      instructorSearch: "target-student@example.com",
      limit: 50,
    });

  expect(results).toHaveLength(1);
  expect(results[0].email).toBe("target-student@example.com");
});

test("matches the resolved student name, not just the email", async () => {
  const t = convexTest(schema, modules);
  await seedAdmin(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_zelda",
      clerkId: "user_zelda",
      email: "unrelated-inbox@example.com",
      firstName: "Zelda",
      lastName: "Zephyr",
      role: "student",
    });
    await seedOnboarding(ctx, {
      email: "unrelated-inbox@example.com",
      status: "completed",
      createdAt: Date.now(),
    });
  });

  const results = await t
    .withIdentity({ subject: "user_admin_search" })
    .query(api.adminOnboarding.listAdminOnboardings, {
      emailSearch: "zelda zephyr",
      instructorSearch: "zelda zephyr",
      limit: 50,
    });

  expect(results).toHaveLength(1);
  expect(results[0].studentName).toBe("Zelda Zephyr");
});
