/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const envKeys = [
  "RESEND_API_KEY",
  "EMAIL_FROM_TRANSACTIONAL",
  "EMAIL_FROM",
  "ALERT_WEBHOOK_URL",
] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

beforeEach(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.EMAIL_FROM_TRANSACTIONAL = "hello@example.com";
  delete process.env.EMAIL_FROM;
  delete process.env.ALERT_WEBHOOK_URL;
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
  overrides: Record<string, unknown> = {},
  userId = "user_buyer"
) {
  const instructorId = await t.run(async (ctx) =>
    ctx.db.insert("instructors", { name: "Ada Instructor" })
  );
  if (userId === "user_buyer") {
    await t.run(async (ctx) => {
      await ctx.db.insert("users", {
        userId: "user_buyer",
        clerkId: "user_buyer",
        email: "buyer@example.com",
        role: "student",
      });
    });
  }
  const packId = await t.run(async (ctx) =>
    ctx.db.insert("sessionPacks", {
      userId,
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
  expect(first).toMatchObject({ skipped: false, claimed: 1, sent: 1, failed: 0 });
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
  expect(pack?.accessReviewNoticeClaimedAt).toBeUndefined();

  const second = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(second).toMatchObject({ skipped: false, claimed: 0, sent: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("uses the signed-in account id when one is already known", async () => {
  const t = convexTest(schema, modules);
  // Pack still under the guest placeholder, but a users row exists for the
  // address: the bell reads the Clerk id, so that is where the notice goes.
  await seedDuePack(t, { userId: "email:buyer@example.com" }, "email:buyer@example.com");
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "buyer@example.com",
      role: "student",
    });
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;

  await t.action(internal.accessReviewNotices.sendAccessReviewNotices, {});

  const notifications = await t.run((ctx) =>
    ctx.db.query("notifications").collect()
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0].userId).toBe("user_buyer");
});

test("a link between claim and mark lands the notice on the account", async () => {
  const t = convexTest(schema, modules);
  const { packId } = await seedDuePack(
    t,
    { userId: "email:buyer@example.com" },
    "email:buyer@example.com"
  );
  const now = Date.now();
  await t.mutation(internal.accessReviewNotices.claimDueAccessReviewPacks, {
    now,
  });

  // The buyer signs up and the pack is linked while the email is in flight.
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_buyer",
      clerkId: "user_buyer",
      email: "buyer@example.com",
      role: "student",
    });
    await ctx.db.patch(packId, { userId: "user_buyer" });
  });

  await t.mutation(internal.accessReviewNotices.markAccessReviewNotified, {
    packId,
    title: "Your sessions are still yours",
    body: "They are yours.",
  });

  const notifications = await t.run((ctx) =>
    ctx.db.query("notifications").collect()
  );
  expect(notifications).toHaveLength(1);
  expect(notifications[0].userId).toBe("user_buyer");
});

test("is inert without email config and does not lease or mark packs", async () => {
  delete process.env.RESEND_API_KEY;
  const t = convexTest(schema, modules);
  const { packId } = await seedDuePack(t);
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: true, claimed: 0 });

  const pack = await t.run((ctx) => ctx.db.get(packId));
  expect(pack?.accessReviewNotifiedAt).toBeUndefined();
  expect(pack?.accessReviewNoticeClaimedAt).toBeUndefined();
  expect(
    await t.run((ctx) => ctx.db.query("notifications").collect())
  ).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();

  // Config drift is recorded even when no webhook is configured.
  const alerts = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({
    event: "email.access_review.config",
    delivered: false,
    deliveryError: "ALERT_WEBHOOK_URL not configured",
  });
});

test("config drift delivers one alert when the webhook is configured", async () => {
  delete process.env.RESEND_API_KEY;
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
  const t = convexTest(schema, modules);
  await seedDuePack(t);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: true, claimed: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
  expect(body.content).toContain("email.access_review.config");

  const alerts = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(alerts).toHaveLength(1);
  expect(alerts[0].delivered).toBe(true);

  // A second run inside the day dedupes.
  await t.action(internal.accessReviewNotices.sendAccessReviewNotices, {});
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("an empty transactional sender falls through to EMAIL_FROM", async () => {
  process.env.EMAIL_FROM_TRANSACTIONAL = "";
  process.env.EMAIL_FROM = "hello@example.com";
  const t = convexTest(schema, modules);
  await seedDuePack(t);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: false, sent: 1, failed: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const alerts = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(alerts).toHaveLength(0);
});

test("a pack without sessions, with a future date, or deleted is ignored", async () => {
  const t = convexTest(schema, modules);
  await seedDuePack(t, { remainingSessions: 0 });
  await seedDuePack(t, { expiresAt: Date.now() + 10 * DAY });
  await seedDuePack(t, { deletedAt: Date.now() });
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: false, claimed: 0 });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a buyer with no address still gets the in-app notice", async () => {
  const t = convexTest(schema, modules);
  await seedDuePack(t, {}, "user_unknown");
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(result).toMatchObject({ skipped: false, claimed: 1, sent: 1 });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(
    await t.run((ctx) => ctx.db.query("notifications").collect())
  ).toHaveLength(1);
});

test("a claimed pack is leased; a failure releases it for the next run", async () => {
  const t = convexTest(schema, modules);
  const { packId } = await seedDuePack(t);
  const now = Date.now();

  const first = await t.mutation(
    internal.accessReviewNotices.claimDueAccessReviewPacks,
    { now }
  );
  expect(first.map((row) => row.packId)).toEqual([packId]);
  const second = await t.mutation(
    internal.accessReviewNotices.claimDueAccessReviewPacks,
    { now: now + 60_000 }
  );
  expect(second).toHaveLength(0);

  await t.mutation(internal.accessReviewNotices.releaseAccessReviewClaim, {
    packId,
  });
  const third = await t.mutation(
    internal.accessReviewNotices.claimDueAccessReviewPacks,
    { now: now + 120_000 }
  );
  expect(third.map((row) => row.packId)).toEqual([packId]);
});

test("a failed send is released and retried on the next run", async () => {
  const t = convexTest(schema, modules);
  const firstPack = await seedDuePack(
    t,
    { userId: "email:one@example.com" },
    "email:one@example.com"
  );
  const secondPack = await seedDuePack(
    t,
    { userId: "email:two@example.com" },
    "email:two@example.com"
  );

  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "boom" })
    .mockResolvedValueOnce({ ok: true, status: 200 })
    .mockResolvedValueOnce({ ok: true, status: 200 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const run = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(run).toMatchObject({ claimed: 2, sent: 1, failed: 1 });

  const firstState = await t.run((ctx) =>
    ctx.db.get(firstPack.packId)
  );
  expect(firstState?.accessReviewNotifiedAt).toBeUndefined();
  expect(firstState?.accessReviewNoticeClaimedAt).toBeUndefined();

  const retry = await t.action(
    internal.accessReviewNotices.sendAccessReviewNotices,
    {}
  );
  expect(retry).toMatchObject({ claimed: 1, sent: 1, failed: 0 });
  expect(
    (await t.run((ctx) => ctx.db.get(firstPack.packId)))?.accessReviewNotifiedAt
  ).toBeTypeOf("number");
  expect(
    (await t.run((ctx) => ctx.db.get(secondPack.packId)))?.accessReviewNotifiedAt
  ).toBeTypeOf("number");
});
