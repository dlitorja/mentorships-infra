/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const originalFlags = {
  enabled: process.env.UNLINKED_BUYERS_DIGEST_ENABLED,
  webhook: process.env.ALERT_WEBHOOK_URL,
};

beforeEach(() => {
  delete process.env.UNLINKED_BUYERS_DIGEST_ENABLED;
  delete process.env.ALERT_WEBHOOK_URL;
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalFlags.enabled === undefined) {
    delete process.env.UNLINKED_BUYERS_DIGEST_ENABLED;
  } else {
    process.env.UNLINKED_BUYERS_DIGEST_ENABLED = originalFlags.enabled;
  }
  if (originalFlags.webhook === undefined) {
    delete process.env.ALERT_WEBHOOK_URL;
  } else {
    process.env.ALERT_WEBHOOK_URL = originalFlags.webhook;
  }
});

async function seedAdmin(t: ReturnType<typeof convexTest>) {
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });
  return t.withIdentity({ subject: "user_admin" });
}

async function seedInstructor(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) =>
    ctx.db.insert("instructors", { name: "Ada Instructor" })
  );
}

test("groups placeholder packs, seats, and workspaces by email", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  const packId = await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 3,
      purchasedAt: Date.now() - 25 * 60 * 60 * 1000,
      status: "active",
    })
  );

  await t.run(async (ctx) => {
    await ctx.db.insert("seatReservations", {
      instructorId,
      userId: "email:buyer@example.com",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    await ctx.db.insert("workspaces", {
      name: "Buyer x Ada",
      ownerId: "email:buyer@example.com",
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
  });

  const result = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    olderThanMs: -60_000,
  });

  expect(result.totalEmails).toBe(1);
  expect(result.totalPacks).toBe(1);
  expect(result.groups[0]).toMatchObject({
    email: "buyer@example.com",
    packCount: 1,
    seatCount: 1,
    workspaceCount: 1,
    remainingSessions: 3,
    totalSessions: 4,
  });
});

test("defaults to >24h and excludes refunded/deleted packs", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);
  const day = 24 * 60 * 60 * 1000;

  await t.run(async (ctx) => {
    await ctx.db.insert("sessionPacks", {
      userId: "email:old@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * day,
      status: "active",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:fresh@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now(),
      status: "active",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:refunded@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * day,
      status: "refunded",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:deleted@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * day,
      status: "active",
      deletedAt: Date.now() - day,
    });
  });

  const result = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {});
  expect(result.groups.map((group) => group.email)).toEqual(["old@example.com"]);
});

test("finds a placeholder workspace whose pack/seat were already linked", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("workspaces", {
      name: "Orphan workspace",
      ownerId: "email:orphan@example.com",
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
  });

  const result = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    olderThanMs: -60_000,
  });

  expect(result.totalEmails).toBe(1);
  expect(result.groups[0]).toMatchObject({
    email: "orphan@example.com",
    packCount: 0,
    seatCount: 0,
    workspaceCount: 1,
  });
  expect(result.groups[0].workspaceIds).toHaveLength(1);
});

test("a capped scan returns a cursor and continues without skipping", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    for (const email of ["a-first@example.com", "b-second@example.com"]) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:${email}`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        status: "active",
      });
    }
  });

  const first = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
  });
  expect(first.truncated).toBe(true);
  expect(first.nextCursor).toBe("a-first@example.com");
  expect(first.groups.map((group) => group.email)).toEqual([
    "a-first@example.com",
  ]);

  const second = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
    afterEmail: first.nextCursor!,
  });
  expect(second.nextCursor).toBeNull();
  expect(second.groups.map((group) => group.email)).toEqual([
    "b-second@example.com",
  ]);
});

test("display limit is separate from the scan cursor and never truncates counts", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    for (const email of ["a@example.com", "b@example.com", "c@example.com"]) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:${email}`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        status: "active",
      });
    }
  });

  // No cap: all three groups are read, but the page shows one. The counts are
  // complete and no cursor is needed.
  const limited = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    limit: 1,
  });
  expect(limited.groups).toHaveLength(1);
  expect(limited.displayLimited).toBe(true);
  expect(limited.totalEmails).toBe(3);
  expect(limited.nextCursor).toBeNull();
});

test("a capped window defers the boundary group instead of skipping it", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    for (const email of ["a@example.com", "b@example.com", "c@example.com"]) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:${email}`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        status: "active",
      });
    }
  });

  const first = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 2,
  });
  expect(first.groups.map((group) => group.email)).toEqual(["a@example.com"]);
  expect(first.nextCursor).toBe("a@example.com");

  const second = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 2,
    afterEmail: first.nextCursor!,
  });
  expect(second.groups.map((group) => group.email)).toEqual([
    "b@example.com",
    "c@example.com",
  ]);
  expect(second.nextCursor).toBeNull();
});

test("a capped window full of excluded rows still continues to the buyer", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    // Alphabetically first, but refunded: consumes the scan budget without
    // producing a buyer.
    await ctx.db.insert("sessionPacks", {
      userId: "email:a-refunded@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "refunded",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:z-buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "active",
    });
  });

  const first = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
  });
  expect(first.groups).toEqual([]);
  expect(first.truncated).toBe(true);
  expect(first.nextCursor).toBe("a-refunded@example.com");

  const second = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
    afterEmail: first.nextCursor!,
  });
  expect(second.groups.map((group) => group.email)).toEqual([
    "z-buyer@example.com",
  ]);
});

test("a table cursor never skips packs when another table read further", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    // Packs A and B, plus a workspace for Z: the workspace page reads Z while
    // the pack page stops at A. A single global cursor would jump to Z and
    // skip B's pack forever.
    for (const email of ["a@example.com", "b@example.com"]) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:${email}`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        status: "active",
      });
    }
    await ctx.db.insert("workspaces", {
      name: "Z workspace",
      ownerId: "email:z@example.com",
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
  });

  const first = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
    olderThanMs: -60_000,
  });
  // The pack table stops at A, so the shared cursor stops there too; the
  // workspace read ahead but its Z group is withheld until the next window.
  expect(first.nextCursor).toBe("a@example.com");
  expect(first.groups.map((group) => group.email)).toEqual(["a@example.com"]);

  const second = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 1,
    olderThanMs: -60_000,
    afterEmail: first.nextCursor!,
  });
  const secondEmails = second.groups.map((group) => group.email);
  expect(secondEmails).toContain("b@example.com");
  expect(secondEmails).toContain("z@example.com");
  expect(secondEmails).not.toContain("a@example.com");
});

test("a buyer split across the scan cap is re-read whole", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);
  const old = Date.now() - 2 * 24 * 60 * 60 * 1000;

  await t.run(async (ctx) => {
    await ctx.db.insert("sessionPacks", {
      userId: "email:a@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: old,
      status: "active",
    });
    // B's refunded pack sorts before its active one, so the cap can split B.
    await ctx.db.insert("sessionPacks", {
      userId: "email:b@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: old,
      status: "refunded",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:b@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: old,
      status: "active",
    });
  });

  // The cap stops after A + B's refunded pack, so B's active pack is not read.
  const first = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 2,
  });
  expect(first.groups.map((group) => group.email)).toEqual(["a@example.com"]);
  expect(first.nextCursor).toBe("a@example.com");

  // B is deferred whole and re-read: the active pack is included, once.
  const second = await admin.query(api.unlinkedBuyers.listUnlinkedBuyers, {
    scanLimit: 2,
    afterEmail: first.nextCursor!,
  });
  expect(second.groups).toHaveLength(1);
  expect(second.groups[0]).toMatchObject({
    email: "b@example.com",
    packCount: 1,
    remainingSessions: 4,
  });
});

test("the digest completes multiple pages without a truncation warning", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t);
  const old = Date.now() - 2 * 24 * 60 * 60 * 1000;

  await t.run(async (ctx) => {
    for (let i = 0; i < 4; i += 1) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:e0${i}@example.com`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: old,
        status: "active",
      });
    }
  });

  process.env.UNLINKED_BUYERS_DIGEST_ENABLED = "true";
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
  global.fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, status: 204 }) as unknown as typeof fetch;

  const result = await t.action(
    internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest,
    { scanLimit: 2 }
  );

  expect(result).toMatchObject({
    skipped: false,
    totalEmails: 4,
    delivered: true,
    truncated: false,
  });
});

test("the digest warns when it stops at the page bound", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t);
  const old = Date.now() - 2 * 24 * 60 * 60 * 1000;

  await t.run(async (ctx) => {
    for (let i = 0; i < 25; i += 1) {
      await ctx.db.insert("sessionPacks", {
        userId: `email:e${String(i).padStart(2, "0")}@example.com`,
        instructorId,
        totalSessions: 4,
        remainingSessions: 4,
        purchasedAt: old,
        status: "active",
      });
    }
  });

  process.env.UNLINKED_BUYERS_DIGEST_ENABLED = "true";
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
  const fetchMock = vi
    .fn()
    .mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest,
    { scanLimit: 1 }
  );

  // One address per page, 20-page bound.
  expect(result).toMatchObject({
    skipped: false,
    totalEmails: 20,
    delivered: true,
    truncated: true,
  });
});

test("the digest follows the cursor past excluded-only windows", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("sessionPacks", {
      userId: "email:a-refunded@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 0,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "refunded",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:z-buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "active",
    });
  });

  process.env.UNLINKED_BUYERS_DIGEST_ENABLED = "true";
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest,
    {}
  );

  expect(result).toMatchObject({ skipped: false, totalEmails: 1, delivered: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("rejects a non-admin caller", async () => {
  const t = convexTest(schema, modules);
  await expect(
    t.query(api.unlinkedBuyers.listUnlinkedBuyers, {})
  ).rejects.toThrow(/Unauthorized/);
});

test("links only the same address and audits the change", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "Buyer@Example.com",
      role: "student",
    });
    const packId = await ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    await ctx.db.insert("seatReservations", {
      instructorId,
      userId: "email:buyer@example.com",
      sessionPackId: packId,
      seatExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    await ctx.db.insert("workspaces", {
      name: "Buyer x Ada",
      ownerId: "email:buyer@example.com",
      instructorId,
      isPublic: false,
      studentImageCount: 0,
      instructorImageCount: 0,
    });
  });

  const linked = await admin.mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
    email: "buyer@example.com",
    clerkUserId: "user_buyer",
  });

  expect(linked).toMatchObject({
    sessionPacks: 1,
    seatReservations: 1,
    workspaces: 1,
  });

  const state = await t.run(async (ctx) => ({
    packs: await ctx.db.query("sessionPacks").collect(),
    seats: await ctx.db.query("seatReservations").collect(),
    workspaces: await ctx.db.query("workspaces").collect(),
    audits: await ctx.db.query("auditLogs").collect(),
  }));

  expect(state.packs[0].userId).toBe("user_buyer");
  expect(state.seats[0].userId).toBe("user_buyer");
  expect(state.workspaces[0].ownerId).toBe("user_buyer");
  expect(state.audits.some((row) => row.action === "unlinked_buyer_linked")).toBe(
    true
  );

  // The placeholder is gone, so a second call is a no-op.
  const again = await admin.mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
    email: "buyer@example.com",
    clerkUserId: "user_buyer",
  });
  expect(again).toMatchObject({ sessionPacks: 0, seatReservations: 0, workspaces: 0 });
});

test("linking a buyer moves their in-app notifications", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);
  const instructorId = await seedInstructor(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "buyer@example.com",
      role: "student",
    });
    await ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "active",
    });
    await ctx.db.insert("notifications", {
      userId: "email:buyer@example.com",
      kind: "access_review",
      title: "Your sessions are still yours",
      dedupeKey: "access-review:fixture",
      read: false,
      createdAt: Date.now(),
    });
  });

  const linked = await admin.mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
    email: "buyer@example.com",
    clerkUserId: "user_buyer",
  });
  expect(linked).toMatchObject({ notificationsMoved: 1 });

  const notifications = await t.run((ctx) =>
    ctx.db.query("notifications").collect()
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0].userId).toBe("user_buyer");
});

test("refuses to link to an account that has not synced", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);

  const error = await admin
    .mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
      email: "buyer@example.com",
      clerkUserId: "user_never_signed_in",
    })
    .catch((caught: unknown) => caught);
  expect((error as { data?: { code?: string } }).data?.code).toBe(
    "ACCOUNT_NOT_SYNCED"
  );
});

test("refuses to link to an account with a different email", async () => {
  const t = convexTest(schema, modules);
  const admin = await seedAdmin(t);

  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_other",
      clerkId: "user_other",
      email: "other@example.com",
      role: "student",
    });
  });

  const error = await admin
    .mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
      email: "buyer@example.com",
      clerkUserId: "user_other",
    })
    .catch((caught: unknown) => caught);
  expect((error as { data?: { code?: string } }).data?.code).toBe(
    "EMAIL_MISMATCH"
  );
});

test("digest is inert until enabled, one message per day, none when clean", async () => {
  const t = convexTest(schema, modules);
  const instructorId = await seedInstructor(t);
  await t.run(async (ctx) => {
    await ctx.db.insert("sessionPacks", {
      userId: "email:buyer@example.com",
      instructorId,
      totalSessions: 4,
      remainingSessions: 4,
      purchasedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
      status: "active",
    });
  });

  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  expect(
    await t.action(internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest, {})
  ).toMatchObject({ skipped: true, totalEmails: 0, delivered: false });
  expect(fetchMock).not.toHaveBeenCalled();

  process.env.UNLINKED_BUYERS_DIGEST_ENABLED = "true";
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";

  const first = await t.action(internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest, {});
  expect(first).toMatchObject({ skipped: false, totalEmails: 1, delivered: true });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const second = await t.action(internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest, {});
  expect(second).toMatchObject({ skipped: false, totalEmails: 1, delivered: false });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // Nothing unlinked → no message even when the flag is on.
  await t.run(async (ctx) => {
    for (const pack of await ctx.db.query("sessionPacks").collect()) {
      await ctx.db.patch(pack._id, { userId: "user_buyer" });
    }
  });
  const clean = await t.action(internal.unlinkedBuyerDigest.runUnlinkedBuyerDigest, {});
  expect(clean).toMatchObject({ skipped: false, totalEmails: 0, delivered: false });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
