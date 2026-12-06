/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const envKeys = ["RESEND_API_KEY", "EMAIL_FROM_TRANSACTIONAL", "EMAIL_FROM"] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

beforeEach(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM_TRANSACTIONAL = "hello@example.com";
  delete process.env.EMAIL_FROM;
});

afterEach(() => {
  global.fetch = originalFetch;
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

const DAY = 24 * 60 * 60 * 1000;

async function seedDuePack(
  t: ReturnType<typeof convexTest>,
  overrides: Record<string, unknown> = {}
) {
  const instructorId = await t.run(async (ctx) =>
    ctx.db.insert("instructors", { name: "Ada Instructor" })
  );
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "buyer@example.com",
      role: "student",
    });
  });
  const packId = await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId: "user_buyer",
      instructorId,
      totalSessions: 4,
      remainingSessions: 2,
      purchasedAt: Date.now() - 90 * DAY,
      expiresAt: Date.now() - DAY,
      status: "active",
      ...overrides,
    })
  );
  return { instructorId, packId };
}

test("sends one notice and records it once", async () => {
  const t = convexTest(schema, modules);
  const { packId } = await seedDuePack(t);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const first = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(first).toMatchObject({ skipped: false, sent: 1, failed: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
  expect(body.to).toBe("buyer@example.com");
  expect(body.subject).toContain("2 sessions with Ada Instructor");

  const notifications = await t.run((ctx) => ctx.db.query("notifications").collect());
  expect(notifications).toHaveLength(1);
  expect(notifications[0]).toMatchObject({
    userId: "user_buyer",
    kind: "access_review",
    dedupeKey: `access-review:${packId}`,
    read: false,
  });

  const pack = await t.run((ctx) => ctx.db.get(packId));
  expect(pack?.accessReviewNotifiedAt).toBeTypeOf("number");

  const second = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(second).toMatchObject({ skipped: false, sent: 0, failed: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("is inert without email config and does not mark packs", async () => {
  delete process.env.RESEND_API_KEY;
  const t = convexTest(schema, modules);
  const { packId } = await seedDuePack(t);
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: true, sent: 0 });

  const pack = await t.run((ctx) => ctx.db.get(packId));
  expect(pack?.accessReviewNotifiedAt).toBeUndefined();
  expect(
    await t.run((ctx) => ctx.db.query("notifications").collect())
  ).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a pack without sessions or with a future date is ignored", async () => {
  const t = convexTest(schema, modules);
  await seedDuePack(t, { remainingSessions: 0 });
  await seedDuePack(t, { expiresAt: Date.now() + 10 * DAY });
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: false, sent: 0 });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a buyer with no address still gets the in-app notice", async () => {
  const t = convexTest(schema, modules);
  // No users row and a Clerk-style id: no address to email.
  await t.run(async (ctx) => {
    const instructorId = await ctx.db.insert("instructors", { name: "Ada" });
    await ctx.db.insert("sessionPacks", {
      userId: "user_unknown",
      instructorId,
      totalSessions: 4,
      remainingSessions: 1,
      purchasedAt: Date.now() - 90 * DAY,
      expiresAt: Date.now() - DAY,
      status: "active",
    });
  });
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: false, sent: 1 });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(
    await t.run((ctx) => ctx.db.query("notifications").collect())
  ).toHaveLength(1);
});
