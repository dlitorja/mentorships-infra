/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

const originalAdminEmails = process.env.ADMIN_EMAILS;

beforeEach(() => {
  process.env.ADMIN_EMAILS = "new-admin@example.com, other@example.com";
});

afterEach(() => {
  if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = originalAdminEmails;
});

/**
 * A fresh environment has no admin row and `syncUser` deliberately refuses
 * client-side admin elevation. The server-side ADMIN_EMAILS allowlist is the
 * trusted bootstrap (the same allowlist `waitlist.ts` uses); a later sync must
 * never elevate an existing row.
 */
test("syncUser seeds an allowlisted email as admin on insert", async () => {
  const t = convexTest(schema, modules);

  const user = await t
    .withIdentity({ subject: "user_new_admin", email: "New-Admin@Example.com" })
    .mutation(api.users.syncUser, { firstName: "New" });

  expect(user?.role).toBe("admin");
});

test("syncUser keeps a non-allowlisted email as student", async () => {
  const t = convexTest(schema, modules);

  const user = await t
    .withIdentity({ subject: "user_student", email: "student@example.com" })
    .mutation(api.users.syncUser, { firstName: "Student" });

  expect(user?.role).toBe("student");
});

test("syncUser never elevates an existing row from the allowlist", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_existing",
      clerkId: "user_existing",
      email: "new-admin@example.com",
      role: "student",
    });
  });

  const user = await t
    .withIdentity({ subject: "user_existing", email: "new-admin@example.com" })
    .mutation(api.users.syncUser, { firstName: "Existing" });

  expect(user?.role).toBe("student");
});

test("syncUser patches an existing identity row on an email change instead of bootstrapping a second admin", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_email_change";
  const existingId = await t.run(async (ctx) => {
    return await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: "old-address@example.com",
      role: "student",
    });
  });

  const user = await t
    .withIdentity({ subject, email: "new-admin@example.com" })
    .mutation(api.users.syncUser, { firstName: "Changed" });

  expect(user?._id).toBe(existingId);
  expect(user?.role).toBe("student");
  expect(user?.email).toBe("new-admin@example.com");

  const rows = await t.run(async (ctx) =>
    ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .collect()
  );
  expect(rows).toHaveLength(1);
});

test("an email change preserves a different linked clerkId (Drive)", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_platform_subject";
  const driveSubject = "user_drive_subject";

  const existingId = await t.run(async (ctx) => {
    return await ctx.db.insert("users", {
      userId: subject,
      clerkId: driveSubject,
      email: "old-drive@example.com",
      role: "student",
    });
  });

  const user = await t
    .withIdentity({ subject, email: "new-admin@example.com" })
    .mutation(api.users.syncUser, { firstName: "Drive" });

  expect(user?._id).toBe(existingId);
  expect(user?.email).toBe("new-admin@example.com");
  expect(user?.clerkId).toBe(driveSubject);
  expect(user?.role).toBe("student");
});

test("an email change also moves split onboarding rows off the old address", async () => {
  const t = convexTest(schema, modules);
  const subject = "user_split_subject";
  const oldEmail = "old-split@example.com";

  const existingId = await t.run(async (ctx) => {
    const identityRow = await ctx.db.insert("users", {
      userId: subject,
      clerkId: subject,
      email: oldEmail,
      role: "student",
    });
    await ctx.db.insert("users", {
      userId: "placeholder:old-split@example.com",
      clerkId: "onboarding:placeholder",
      email: oldEmail,
      role: "student",
    });
    return identityRow;
  });

  const user = await t
    .withIdentity({ subject, email: "new-split@example.com" })
    .mutation(api.users.syncUser, { firstName: "Split" });

  expect(user?._id).toBe(existingId);
  expect(user?.email).toBe("new-split@example.com");

  const rows = await t.run(async (ctx) =>
    ctx.db.query("users").collect()
  );
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.email === "new-split@example.com")).toBe(true);
});
