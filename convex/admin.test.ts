/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

// ---------------------------------------------------------------------------
// getMyRole
//
// Authoritative role check consumed by the apps/web, apps/marketing, and
// apps/platform `requireRoleForApi("admin")` helpers (Convex-wins pattern).
// The query returns `{ role }` from the `users` table keyed by
// `identity.subject` via the `by_userId` and `by_clerkId` indexes.
// ---------------------------------------------------------------------------

test("getMyRole: returns { role: null } when caller has no identity", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_a",
      clerkId: "user_a",
      email: "a@example.com",
      role: "admin",
    });
  });
  const result = await t.query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: null });
});

test("getMyRole: returns 'admin' when users.role is 'admin' (byUserId match)", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_admin_role";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "admin-role@example.com",
      role: "admin",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "admin" });
});

test("getMyRole: returns 'student' when users.role is 'student'", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_student_role";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "student-role@example.com",
      role: "student",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "student" });
});

test("getMyRole: returns 'instructor' when users.role is 'instructor'", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_instructor_role";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "instructor-role@example.com",
      role: "instructor",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "instructor" });
});

test("getMyRole: returns null when role is unset (legacy record)", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_unset_role";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "unset-role@example.com",
      // role intentionally omitted — matches the legacy path
      // `convex/migrations.ts:backfillNotificationPreferences` documents.
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: null });
});

test("getMyRole: falls back to by_clerkId index when by_userId misses", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_clerk_only";
  await t.run(async (ctx) => {
    // userId differs from identity.subject; only clerkId matches.
    await ctx.db.insert("users", {
      userId: "user_some_other",
      clerkId: subject,
      email: "clerk-only@example.com",
      role: "admin",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "admin" });
});

test("getMyRole: linked admin row beats non-admin primary row (admin on by_clerkId wins)", async () => {
  // Greptile R2 P1: a user can have two `users` rows — a primary
  // (e.g. student) keyed by `userId`, plus an admin-linked row keyed
  // by `clerkId`. Mirror `isAdminUser`'s precedence: admin on
  // EITHER index is treated as admin.
  const t = convexTest(schema, modules);
  const subject = "user_linked_admin";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: "user_some_other",
      email: "primary@example.com",
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: "user_some_other",
      clerkId: subject,
      email: "linked@example.com",
      role: "admin",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "admin" });
});

test("getMyRole: admin on by_userId wins even when by_clerkId row has a non-admin role", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_primary_admin";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "primary@example.com",
      role: "admin",
    });
    await ctx.db.insert("users", {
      userId: "user_some_other",
      clerkId: subject,
      email: "linked@example.com",
      role: "student",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: "admin" });
});

test("getMyRole: returns { role: null } when no users row matches either index", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_unknown";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_a",
      clerkId: "user_a",
      email: "a@example.com",
      role: "admin",
    });
  });
  const result = await t.withIdentity({ subject }).query(api.admin.getMyRole, {});
  expect(result).toEqual({ role: null });
});

// ---------------------------------------------------------------------------
// updateUserRole
//
// Greptile P1 #1 (PR #904): demoting via `updateUserRole` must also patch
// any linked `users` row matched by `by_clerkId`. Otherwise a demoted
// admin could keep admin access via the linked row.
// ---------------------------------------------------------------------------

test("updateUserRole: patches the primary by_userId row", async () => {
  const t = convexTest(schema, modules);
  const adminSubject = "user_admin_actor";
  const targetSubject = "user_admin_target";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: adminSubject,
      clerkId: adminSubject,
      email: "actor@example.com",
      role: "admin",
    });
    await ctx.db.insert("users", {
      userId: targetSubject,
      clerkId: targetSubject,
      email: "target@example.com",
      role: "admin",
    });
  });
  await t
    .withIdentity({ subject: adminSubject })
    .mutation(api.users.updateUserRole, { userId: targetSubject, role: "student" });

  const result = await t
    .withIdentity({ subject: targetSubject })
    .query(api.admin.getMyRole, {});
  expect(result.role).toBe("student");
});

test("updateUserRole: demoting also patches a linked by_clerkId admin row (P1 #1)", async () => {
  // The target has TWO `users` rows: a primary (keyed by userId) plus a
  // linked admin row keyed by clerkId. Demoting must patch BOTH rows,
  // otherwise the linked row keeps admin access via `getMyRole`.
  const t = convexTest(schema, modules);
  const adminSubject = "user_admin_actor_2";
  const targetSubject = "user_linked_admin_target";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: adminSubject,
      clerkId: adminSubject,
      email: "actor2@example.com",
      role: "admin",
    });
    // Primary row: userId === subject, role=admin.
    await ctx.db.insert("users", {
      userId: targetSubject,
      clerkId: targetSubject,
      email: "primary@example.com",
      role: "admin",
    });
    // Linked row: userId = something else, clerkId === subject, role=admin.
    await ctx.db.insert("users", {
      userId: "user_some_other_target",
      clerkId: targetSubject,
      email: "linked@example.com",
      role: "admin",
    });
  });

  await t
    .withIdentity({ subject: adminSubject })
    .mutation(api.users.updateUserRole, { userId: targetSubject, role: "student" });

  // The primary row is now student.
  const primaryAfter = await t.run(async (ctx) => {
    const row = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", targetSubject))
      .first();
    return row?.role;
  });
  expect(primaryAfter).toBe("student");

  // The linked row is now student too — the demotion is consistent.
  const linkedAfter = await t.run(async (ctx) => {
    const row = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", targetSubject))
      .first();
    return row?.role;
  });
  expect(linkedAfter).toBe("student");

  // And getMyRole reflects the demotion.
  const result = await t
    .withIdentity({ subject: targetSubject })
    .query(api.admin.getMyRole, {});
  expect(result.role).toBe("student");
});

test("updateUserRole: linked-row lookup uses args.userId, not target.clerkId (P1 #8)", async () => {
  // Greptile P1 #8: the linked-row patch must look up by the Clerk
  // user ID of the target (which is `args.userId` in normal
  // operation), not by `targetUser.clerkId`. If `targetUser.clerkId`
  // is stale or points at a different account, patching by it would
  // demote the wrong user. Seed an unrelated row whose clerkId would
  // be a false match for the old (buggy) lookup, and verify it is
  // NOT patched.
  const t = convexTest(schema, modules);
  const adminSubject = "user_admin_actor_3";
  const targetSubject = "user_target_with_wrong_clerkId";
  const otherClerkAccount = "user_some_other_clerk_account";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: adminSubject,
      clerkId: adminSubject,
      email: "actor3@example.com",
      role: "admin",
    });
    // Target row: userId === subject, but clerkId is set to an
    // unrelated account (the stale-link case). This is the buggy
    // setup: if the old code looked up by `targetUser.clerkId`, it
    // would find the otherClerkAccount row and demote it.
    await ctx.db.insert("users", {
      userId: targetSubject,
      clerkId: otherClerkAccount,
      email: "target-wrong@example.com",
      role: "admin",
    });
    // The unrelated row that the buggy lookup would have hit.
    await ctx.db.insert("users", {
      userId: otherClerkAccount,
      clerkId: otherClerkAccount,
      email: "other@example.com",
      role: "admin",
    });
  });

  await t
    .withIdentity({ subject: adminSubject })
    .mutation(api.users.updateUserRole, { userId: targetSubject, role: "student" });

  // Target row is now student.
  const targetAfter = await t.run(async (ctx) => {
    const row = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", targetSubject))
      .first();
    return row?.role;
  });
  expect(targetAfter).toBe("student");

  // The unrelated account's row is NOT demoted.
  const otherAfter = await t.run(async (ctx) => {
    const row = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", otherClerkAccount))
      .first();
    return row?.role;
  });
  expect(otherAfter).toBe("admin");
});

test("updateUserRole: patches ALL linked rows on the same clerkId, not just the first (P1 #9)", async () => {
  // Greptile P1 #9: the by_clerkId index can return multiple rows.
  // Using `.first()` only patches one. The fix uses `.collect()` and
  // patches every row except the target itself.
  const t = convexTest(schema, modules);
  const adminSubject = "user_admin_actor_4";
  const targetSubject = "user_target_with_many_links";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: adminSubject,
      clerkId: adminSubject,
      email: "actor4@example.com",
      role: "admin",
    });
    // Primary row.
    await ctx.db.insert("users", {
      userId: targetSubject,
      clerkId: targetSubject,
      email: "primary4@example.com",
      role: "admin",
    });
    // Two linked rows with the same clerkId (admin + support overlay).
    await ctx.db.insert("users", {
      userId: "user_link_a",
      clerkId: targetSubject,
      email: "linkA@example.com",
      role: "admin",
    });
    await ctx.db.insert("users", {
      userId: "user_link_b",
      clerkId: targetSubject,
      email: "linkB@example.com",
      role: "admin",
    });
  });

  await t
    .withIdentity({ subject: adminSubject })
    .mutation(api.users.updateUserRole, { userId: targetSubject, role: "student" });

  // All three rows (primary + 2 linked) must now be student.
  const rolesAfter = await t.run(async (ctx) => {
    const rows = await ctx.db
      .query("users")
      .withIndex("by_clerkId", (q) => q.eq("clerkId", targetSubject))
      .collect();
    return rows.map((r) => r.role);
  });
  expect(rolesAfter).toEqual(["student", "student", "student"]);

  // And getMyRole reflects the demotion.
  const result = await t
    .withIdentity({ subject: targetSubject })
    .query(api.admin.getMyRole, {});
  expect(result.role).toBe("student");
});

test("updateUserRole: refuses when caller is not admin", async () => {
  const t = convexTest(schema, modules);
  const studentSubject = "user_student_actor";
  const targetSubject = "user_some_target";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: studentSubject,
      clerkId: studentSubject,
      email: "student-actor@example.com",
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: targetSubject,
      clerkId: targetSubject,
      email: "target@example.com",
      role: "student",
    });
  });
  await expect(
    t
      .withIdentity({ subject: studentSubject })
      .mutation(api.users.updateUserRole, { userId: targetSubject, role: "admin" })
  ).rejects.toThrow(/Admin access required/);
});

test("updateUserRole: a drive-linked admin cannot demote their own account", async () => {
  // The row carries the platform id in `userId` and the drive id in
  // `clerkId`. The admin signs in through the drive app (subject = clerkId)
  // and the Users page sends the canonical `userId`, so a subject-only
  // self-check misses the pair and lets them demote themselves.
  const t = convexTest(schema, modules);
  const platformId = "user_platform_self";
  const driveId = "user_drive_self";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: platformId,
      clerkId: driveId,
      email: "self-admin@example.com",
      role: "admin",
    });
  });

  await expect(
    t
      .withIdentity({ subject: driveId })
      .mutation(api.users.updateUserRole, { userId: platformId, role: "student" })
  ).rejects.toThrow(/Cannot change your own role/);
});

test("softDeleteUser / hardDeleteUser: a drive-linked admin cannot delete their own account", async () => {
  const t = convexTest(schema, modules);
  const platformId = "user_platform_self_delete";
  const driveId = "user_drive_self_delete";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: platformId,
      clerkId: driveId,
      email: "self-delete-admin@example.com",
      role: "admin",
    });
  });

  await expect(
    t
      .withIdentity({ subject: driveId })
      .mutation(api.users.softDeleteUser, { userId: platformId })
  ).rejects.toThrow(/Cannot delete your own account/);

  await expect(
    t
      .withIdentity({ subject: driveId })
      .mutation(api.users.hardDeleteUser, { userId: platformId })
  ).rejects.toThrow(/Cannot delete your own account/);
});

// ---------------------------------------------------------------------------
// bootstrapAdminRoleOnce
//
// Greptile P1 #2 (PR #904): atomic first-time admin bootstrap. Single
// Convex transaction doing precondition + insert + audit. Replaces the
// multi-call dance (fetchQuery → syncUser → /users/set-role) that had
// a race window.
//
// Greptile P2 #3: existing row is rejected even when its role is unset.
// ---------------------------------------------------------------------------

test("bootstrapAdminRoleOnce: inserts a new admin row when no users row exists", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_first_time_admin";
  const email = "first-time-admin@example.com";
  const result = await t.mutation(internal.users.bootstrapAdminRoleOnce, {
    userId: subject,
    actorId: subject,
    email,
  });
  expect(result.role).toBe("admin");
  expect(result.userId).toBe(subject);
  expect(result.clerkId).toBe(subject);
  // Greptile P1 #7 (PR #904): the email must be persisted so the
  // subsequent Clerk-webhook `syncUser` (which looks up by `by_email`)
  // finds the row instead of inserting a duplicate.
  expect(result.email).toBe(email);

  const fetched = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .first();
  });
  expect(fetched?.role).toBe("admin");
  expect(fetched?.email).toBe(email);
});

test("bootstrapAdminRoleOnce: refuses when email is empty (P1 #10)", async () => {
  // Greptile P1 #10: an empty-email bootstrap row would be missed by
  // the later `syncUser` (which looks up by email) and produce a
  // duplicate row. The mutation now requires a non-empty email; the
  // HTTP route surfaces a 502 if it cannot resolve one.
  const t = convexTest(schema, modules);
  await expect(
    t.mutation(internal.users.bootstrapAdminRoleOnce, {
      userId: "user_no_email_target",
      actorId: "user_no_email_target",
      email: "",
    })
  ).rejects.toThrow(/email is required/);
});

test("bootstrapAdminRoleOnce: refuses when a by_userId row already exists", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_existing_student";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "existing@example.com",
      role: "student",
    });
  });
  await expect(
    t.mutation(internal.users.bootstrapAdminRoleOnce, {
      userId: subject,
      actorId: subject,
      email: "existing@example.com",
    })
  ).rejects.toThrow(/Refusing bootstrap/);
});

test("bootstrapAdminRoleOnce: refuses when a by_clerkId row already exists (linked-account attempt)", async () => {
  // Greptile P2 #3: a row exists by clerkId (different userId) but no
  // role. The bootstrap must still reject — first-time means no row at
  // all, not "no role set".
  const t = convexTest(schema, modules);
  const subject = "user_clerk_only_target";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_some_other_id",
      clerkId: subject,
      email: "linked-existing@example.com",
      // role intentionally unset
    });
  });
  await expect(
    t.mutation(internal.users.bootstrapAdminRoleOnce, {
      userId: subject,
      actorId: subject,
      email: "linked-existing@example.com",
    })
  ).rejects.toThrow(/Refusing bootstrap/);
});

test("bootstrapAdminRoleOnce: writes an audit log row", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_audit_target";
  await t.mutation(internal.users.bootstrapAdminRoleOnce, {
    userId: subject,
    actorId: subject,
    email: "audit@example.com",
  });
  const audits = await t.run(async (ctx) => {
    return await ctx.db.query("auditLogs").collect();
  });
  expect(audits).toHaveLength(1);
  expect(audits[0].action).toBe("bootstrap_admin_role");
  expect(audits[0].targetType).toBe("user");
  expect(audits[0].targetId).toBe(subject);
});

test("syncUser + bootstrapAdminRoleOnce: mixed-case Clerk email finds the bootstrap row (P1 #11)", async () => {
  // Greptile P1 #11 (PR #904 follow-up): if a new admin's Clerk
  // email contains uppercase letters, `bootstrapAdminRoleOnce`
  // stores it in lowercase, but `syncUser` previously looked up
  // by the original case. The later sync would miss the admin
  // row and insert a duplicate. Both paths now use lowercased
  // emails; this test proves that by actually running syncUser
  // (not just hand-rolling the lookup — Greptile P2 #1).
  const t = convexTest(schema, modules);
  const subject = "user_mixed_case_admin";
  const mixedCaseEmail = "Mixed.Case@Example.COM";
  const loweredEmail = mixedCaseEmail.toLowerCase();

  // Bootstrap first (admin-only path) — uses lowercase email.
  await t.mutation(internal.users.bootstrapAdminRoleOnce, {
    userId: subject,
    actorId: subject,
    email: mixedCaseEmail,
  });

  // Now run syncUser as the same Clerk identity, but with a
  // mixed-case email in identity.email (mirrors what Clerk
  // actually sends). syncUser must find the bootstrap row, not
  // insert a duplicate.
  await t
    .withIdentity({ subject, email: mixedCaseEmail })
    .mutation(api.users.syncUser, { firstName: "Mixed" });

  const rows = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .collect();
  });
  expect(rows).toHaveLength(1);
  expect(rows[0].role).toBe("admin");
  expect(rows[0].email).toBe(loweredEmail);
  expect(rows[0].firstName).toBe("Mixed");
});

test("syncUser: refuses to merge when an existing row's clerkId differs (P1 #12 security)", async () => {
  // Greptile P1 #12 (PR #905, security): if a new Clerk account's
  // email normalizes to one already in the users table, syncUser
  // must NOT silently merge it onto the existing row. Otherwise
  // an attacker who creates a Clerk account with email
  // `Admin@Example.com` could inherit an existing admin row.
  // The mitigation refuses and surfaces the conflict.
  const t = convexTest(schema, modules);
  const adminSubject = "user_existing_admin";
  const adminEmail = "admin@example.com";
  const attackerSubject = "user_attacker_clerk";
  const attackerEmail = "Admin@Example.COM"; // normalizes to admin@example.com

  // Bootstrap an admin with a Clerk account that owns the email.
  await t.mutation(internal.users.bootstrapAdminRoleOnce, {
    userId: adminSubject,
    actorId: adminSubject,
    email: adminEmail,
  });

  // A different Clerk account (the attacker) tries to sync with
  // an email that normalizes to the admin's row. syncUser must
  // refuse, NOT overwrite the admin row's userId/clerkId.
  await expect(
    t
      .withIdentity({ subject: attackerSubject, email: attackerEmail })
      .mutation(api.users.syncUser, {})
  ).rejects.toThrow(/Refusing to link/i);

  // The admin row is unchanged.
  const adminRow = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", adminSubject))
      .first();
  });
  expect(adminRow?.clerkId).toBe(adminSubject);
  expect(adminRow?.role).toBe("admin");
});

test("syncUser: userId matching the live Clerk subject wins over a stale clerkId", async () => {
  // Production regression: a Clerk account was recreated, leaving
  // `users.userId` = the live `user_…` id and `users.clerkId` = the deleted
  // one. `isOwnedByIdentity` only trusted `clerkId`, so the real owner's
  // syncUser threw "Refusing to link" and every profile-image upload 500'd
  // (the upload route syncs the user first).
  //
  // `clerkId` is now also the link to a second Clerk app
  // (apps/huckleberry-drive), so syncUser must find the row through the
  // live `userId` without rewriting the existing `clerkId`. Re-keying it
  // is what silently unlinked drive accounts on every platform visit.
  const t = convexTest(schema, modules);
  const liveClerkId = "user_liveClerk123";
  const staleClerkId = "user_deletedClerk456";
  const email = "recreated-account@example.com";

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: liveClerkId,
      clerkId: staleClerkId,
      email,
      role: "admin",
    });
  });

  const synced = await t
    .withIdentity({ subject: liveClerkId, email })
    .mutation(api.users.syncUser, {});

  expect(synced).not.toBeNull();
  expect(synced?.userId).toBe(liveClerkId);
  // The existing secondary identity is preserved, not overwritten.
  expect(synced?.clerkId).toBe(staleClerkId);
  expect(synced?.role).toBe("admin");

  const rows = await t.run(async (ctx) =>
    ctx.db
      .query("users")
      .withIndex("by_email", (q) => q.eq("email", email))
      .collect(),
  );
  expect(rows).toHaveLength(1);
});

test("syncUser: preserves a linked huckleberry-drive clerkId", async () => {
  // A user with both a platform account (`userId`) and a drive account
  // (`clerkId`) must keep the drive link across platform syncs. When
  // syncUser rewrote `clerkId` to the platform subject, the next drive
  // sign-in could not resolve the row and the drive dashboard looped
  // between /sign-in and /dashboard.
  const t = convexTest(schema, modules);
  const platformClerkId = "user_platformClerk123";
  const driveClerkId = "user_driveClerk456";
  const email = "linked-user@example.com";

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: platformClerkId,
      clerkId: driveClerkId,
      email,
      role: "instructor",
    });
  });

  const synced = await t
    .withIdentity({ subject: platformClerkId, email })
    .mutation(api.users.syncUser, { firstName: "Linked" });

  expect(synced?.userId).toBe(platformClerkId);
  expect(synced?.clerkId).toBe(driveClerkId);
  expect(synced?.firstName).toBe("Linked");
});

test("syncUser: legacy mixed-case migrated row is still findable (P1 #13)", async () => {
  // Greptile P1 #13 (PR #905): rows written before normalization
  // (mixed-case `email`) must still be reachable from syncUser
  // so we don't duplicate them. syncUser falls back to a raw
  // by_email lookup when the normalized lookup misses.
  const t = convexTest(schema, modules);
  const subject = "user_legacy_migrated";
  const legacyEmail = "Legacy.User@Example.COM"; // raw, not lowercased

  // Seed a row directly with a mixed-case email (simulates the
  // pre-normalization state).
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      email: legacyEmail,
      clerkId: subject,
      role: "student",
    });
  });

  // syncUser with the same identity should find the legacy row,
  // NOT insert a new one. The resulting email stays as it was
  // (legacy data; we don't mutate it).
  await t
    .withIdentity({ subject, email: legacyEmail })
    .mutation(api.users.syncUser, {});

  const rows = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .collect();
  });
  expect(rows).toHaveLength(1);
});

test("getCurrentUser: returns the row for a mixed-case Clerk email (P1 #14)", async () => {
  // Greptile P1 #14 (PR #905): syncUser now writes emails in
  // lowercase. getCurrentUser must look up the lowercased form
  // or a new user with a mixed-case Clerk email would have an
  // empty dashboard (calendar can't find them).
  const t = convexTest(schema, modules);
  const subject = "user_calendar_mixed_case";
  const mixedCaseEmail = "Calendar.Mixed@Example.COM";

  await t
    .withIdentity({ subject, email: mixedCaseEmail })
    .mutation(api.users.syncUser, {});

  const got = await t
    .withIdentity({ subject, email: mixedCaseEmail })
    .query(api.users.getCurrentUser, {});
  expect(got).not.toBeNull();
  expect(got?.userId).toBe(subject);
});

test("getCurrentUser: returns null when another account's row matches by email (P1 #15 security)", async () => {
  // Greptile P1 #15 (PR #905, security): syncUser refuses to
  // link when a found row's clerkId differs from the caller.
  // getCurrentUser must also refuse to RETURN another account's
  // row, otherwise the calendar would expose the other account's
  // profile and role.
  const t = convexTest(schema, modules);
  const adminSubject = "user_getcurrent_admin";
  const adminEmail = "admin@example.com";
  const attackerSubject = "user_getcurrent_attacker";
  const attackerEmail = "Admin@Example.COM";

  await t.mutation(internal.users.bootstrapAdminRoleOnce, {
    userId: adminSubject,
    actorId: adminSubject,
    email: adminEmail,
  });

  // Attacker is authenticated and asks "what's my user row?"
  // Their email normalizes to the admin's row, but they don't
  // own it. Must return null.
  const got = await t
    .withIdentity({ subject: attackerSubject, email: attackerEmail })
    .query(api.users.getCurrentUser, {});
  expect(got).toBeNull();
});

test("syncUser: claims a migrated_* placeholder row on first authentication (P1 #16)", async () => {
  // Greptile P1 #16 (PR #905): the historical migration script
  // wrote `clerkId = "migrated_<userId>"` for rows whose user
  // already had a real Clerk userId in `userId`. The first sync
  // for that user must claim the row (not refuse it), and
  // upgrade clerkId to the real subject so subsequent syncs
  // take the fast path.
  const t = convexTest(schema, modules);
  const subject = "user_legacy_migrated_claim";
  const email = "legacy-claim@example.com";

  // Seed a row in the historical migrated_* form.
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      email,
      clerkId: `migrated_${subject}`,
      role: "student",
    });
  });

  await t.withIdentity({ subject, email }).mutation(api.users.syncUser, {});

  const row = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .first();
  });
  expect(row?.clerkId).toBe(subject);
  expect(row?.role).toBe("student");
});

test("syncUser: claims a placeholder_* row created by admin createUser (P1 #17)", async () => {
  // Greptile P1 #17 (PR #905): `createUser` writes
  // `clerkId = "placeholder_<userId>"` when no Clerk link has
  // been established yet. The first sync for that user must
  // claim the row (not refuse it).
  const t = convexTest(schema, modules);
  const subject = "user_placeholder_claim";
  const email = "placeholder-claim@example.com";

  // Seed a row in createUser's placeholder form.
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      email,
      clerkId: `placeholder_${subject}`,
      role: "student",
    });
  });

  await t.withIdentity({ subject, email }).mutation(api.users.syncUser, {});

  const row = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .first();
  });
  expect(row?.clerkId).toBe(subject);
  expect(row?.role).toBe("student");
});

test("syncUser: legacy mixed-case row wins over newer normalized row for same email (P1 #18)", async () => {
  // Greptile P1 #18 (PR #905): if a legacy user has a mixed-case
  // email row AND a different account has a normalized row for
  // the same address, the legitimate user's syncUser must claim
  // their legacy row, not refuse with "already in use by another
  // account". The probe-for-owned-row-first ordering handles
  // this case.
  const t = convexTest(schema, modules);
  const legacySubject = "user_legacy_email_row";
  const otherSubject = "user_other_normalized_row";
  const mixedCaseEmail = "Mixed.Case@Example.COM";
  const normalizedEmail = mixedCaseEmail.toLowerCase();

  // Legacy row (mixed-case email, the legitimate user).
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: legacySubject,
      email: mixedCaseEmail,
      clerkId: legacySubject,
      role: "student",
    });
  });
  // Other account's row (normalized email, a different user).
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: otherSubject,
      email: normalizedEmail,
      clerkId: otherSubject,
      role: "student",
    });
  });

  // The legitimate user signs in with the mixed-case email.
  // syncUser must find THEIR row (by the raw-email lookup)
  // and patch it, not refuse.
  await t
    .withIdentity({ subject: legacySubject, email: mixedCaseEmail })
    .mutation(api.users.syncUser, { firstName: "Legacy" });

  const legacy = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", legacySubject))
      .first();
  });
  expect(legacy?.firstName).toBe("Legacy");
  // The other account's row is untouched.
  const other = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", otherSubject))
      .first();
  });
  expect(other?.email).toBe(normalizedEmail);
  expect(other?.firstName).toBeUndefined();
});

test("syncUser: owner's row is found even if NOT first in by_email (P1 #19)", async () => {
  // Greptile P1 #19 (PR #905): if multiple rows share the same
  // email (legacy data), the caller's OWN row may not be the
  // FIRST one returned by the by_email index. We must scan all
  // matching rows for one owned by the caller, not just the
  // first.
  const t = convexTest(schema, modules);
  const ownerSubject = "user_owner_second";
  const otherSubject = "user_other_first";
  const email = "shared@example.com";

  // Seed the other row FIRST so it sorts ahead of the owner row.
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: otherSubject,
      email,
      clerkId: otherSubject,
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: ownerSubject,
      email,
      clerkId: ownerSubject,
      role: "student",
    });
  });

  // Owner's syncUser must find their row, not the other row.
  await t
    .withIdentity({ subject: ownerSubject, email })
    .mutation(api.users.syncUser, { firstName: "Owner" });

  const owner = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", ownerSubject))
      .first();
  });
  expect(owner?.firstName).toBe("Owner");
  // The other row is unchanged.
  const other = await t.run(async (ctx) => {
    return await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", otherSubject))
      .first();
  });
  expect(other?.firstName).toBeUndefined();
});

// ---------------------------------------------------------------------------
// syncUser role downgrades are now REFUSED for admin rows.
//
// PR-D (Issue 1) Greptile P1 follow-up: when a Clerk account was promoted
// to admin via the platform's admin path
// (updateUserRole → setUserRoleTrusted audit-logged) without Clerk
// publicMetadata.role being touched, the next auto-fired /api/auth/sync
// POST would forward `role: "student"` from the stale Clerk metadata
// and syncUser would downgrade the row back to student. Admin role is
// only revocable through the trusted internal mutation
// `setUserRoleTrusted` so the audit log captures the change.
// ---------------------------------------------------------------------------

test("syncUser: refuses to downgrade admin to student via client-side sync", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_admin_no_downgrade";
  const email = "admin-downgrade-student@example.com";
  // Seed a row that's already admin (e.g., promoted through
  // setUserRoleTrusted after a /admin grant).
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "admin",
    });
  });
  // Forward the stale Clerk metadata value (still "student" because
  // the promotion path went through setUserRoleTrusted, not Clerk).
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "student" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  // The role must STAY admin; client-side sync cannot revoke it.
  expect(row?.role).toBe("admin");
});

test("syncUser: refuses to downgrade admin to instructor via client-side sync", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_admin_no_instr_downgrade";
  const email = "admin-downgrade-instructor@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "admin",
    });
  });
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "instructor" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  expect(row?.role).toBe("admin");
});

// PR-D Greptile round-3 (GitHub bot, review comment ~4273002412):
// the previous round-2 fix only protected `admin` rows. `instructor`
// and `video_editor` trusted assignments were still being overwritten
// with stale Clerk metadata values. Extend the guard so client-side
// sync preserves any non-null trusted role; role changes flow through
// `setUserRoleTrusted` for the audit log.
test("syncUser: refuses to overwrite trusted instructor role with stale student metadata", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_trusted_instructor_no_student";
  const email = "instructor-trusted@example.com";
  // Seed both an instructors row (the role's "leash") AND a users
  // row whose current role is `instructor` — the trusted assignment
  // pre-dates any Clerk metadata update.
  await t.run(async (ctx) => {
    await ctx.db.insert("instructors", {
      userId: subject,
      name: "Trusted Instructor",
    });
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "instructor",
    });
  });
  // Forward stale Clerk metadata — Clerk still says "student".
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "student" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  // Role must STAY instructor — syncUser cannot demote a trusted
  // assignment via stale Clerk metadata.
  expect(row?.role).toBe("instructor");
});

test("syncUser: refuses to overwrite trusted video_editor role with stale student metadata", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_trusted_video_editor_no_student";
  const email = "video-editor-trusted@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "video_editor",
    });
  });
  // Forward stale Clerk metadata — e.g., user revoked their
  // video_editor in Clerk but the admin path set the Convex role.
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "student" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  expect(row?.role).toBe("video_editor");
});

test("syncUser: refuses to overwrite trusted student with stale instructor metadata when no current instructors row exists", async () => {
  // The instructor-handling branch refuses when the user has no
  // matching `instructors` row, but ALSO must refuse overwriting
  // a trusted `student` role with an instructor claim even if some
  // unrelated instructor record happened to exist. Pinned to
  // match the current rule: instructor assignment requires
  // `currentRole === undefined || currentRole === "instructor"`,
  // i.e., NEVER overwrite a student assignment with an instructor
  // claim.
  const t = convexTest(schema, modules);
  const subject = "user_trusted_student_no_instr_overwrite";
  const email = "student-trusted-instr-claim@example.com";
  await t.run(async (ctx) => {
    // Has an instructor row (the privilege leash) BUT also a
    // trusted student assignment on the user. This is the
    // ambiguous case the round-3 fix resolves.
    await ctx.db.insert("instructors", {
      userId: subject,
      name: "Ambiguous Identity",
    });
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "student",
    });
  });
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "instructor" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  // Trusted student assignment wins; refuse the instructor claim.
  expect(row?.role).toBe("student");
});

test("syncUser: assigns first-time role for unassigned legacy rows", async () => {
  // Round-3 sanity check: an unassigned row (role field
  // undefined) MUST still accept Clerk's forwarded role. Without
  // this branch, every legacy user would be stuck as undefined
  // forever even on the first sync. (currentRole === undefined
  // is the only assignment-eligible state across all branches.)
  const t = convexTest(schema, modules);
  const subject = "user_unassigned_first_sync";
  const email = "unassigned-first-sync@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      // role omitted / undefined
    });
  });
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "student" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  expect(row?.role).toBe("student");
});

test("syncUser: refuses non-idempotent role changes between non-null roles (round-3 policy)", async () => {
  // PR-D round-3 follow-up to round-2: client-side sync NEVER
  // rewrites a non-null role to a different non-null role, even
  // when BOTH are non-admin. Instructor -> video_editor
  // transitions must go through `setUserRoleTrusted`. The
  // round-2 test that asserted instructor -> video_editor was
  // permitted documented the OLD (unsafe) policy; this case is
  // now pinned to the round-3 contract.
  const t = convexTest(schema, modules);
  const subject = "user_instr_no_video_overwrite";
  const email = "instr-no-video-overwrite@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "instructor",
    });
  });
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "video_editor" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  // Round-3 contract: trusted instructor assignment is preserved.
  expect(row?.role).toBe("instructor");
});

test("syncUser: idempotent re-sync with matching role is a no-op", async () => {
  // Sanity check for the round-3 idempotent branch: if the
  // forwarded role matches the trusted role, the patch should
  // keep it (and not, e.g., accidentally NULL the field). This
  // pins the "currentRole === requested" branch.
  const t = convexTest(schema, modules);
  const subject = "user_idempotent_resync";
  const email = "idempotent-resync@example.com";
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email,
      role: "instructor",
      firstName: "Idempotent",
    });
  });
  await t
    .withIdentity({ subject, email })
    .mutation(api.users.syncUser, { role: "instructor", firstName: "Idempotent" });
  const row = await t.run(async (ctx) =>
    ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", subject)).first()
  );
  expect(row?.role).toBe("instructor");
  expect(row?.firstName).toBe("Idempotent");
});
