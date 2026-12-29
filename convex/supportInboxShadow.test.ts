/// <reference types="vite/client" />
import { afterEach, describe, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import {
  SUPPORT_INBOX_ALERTING_ENABLED_FLAG,
  SUPPORT_INBOX_DISCORD_WEBHOOK_ENV,
  SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG,
  SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV,
  SUPPORT_INBOX_SHADOW_MS,
  SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG,
  SUPPORT_INBOX_URGENT_EVENT,
} from "./lib/supportInboxPolicy";
import type { SupportInboxDigestRunSummary } from "./supportInboxShadow";

const modules = import.meta.glob("./**/*.ts");

const originalFetch = globalThis.fetch;
const originalEnv = {
  urgent: process.env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG],
  muse: process.env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG],
  discord: process.env[SUPPORT_INBOX_DISCORD_WEBHOOK_ENV],
  museWebhook: process.env[SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV],
  httpKey: process.env.CONVEX_HTTP_KEY,
};

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function setDigestEnv(options: {
  urgent?: string;
  muse?: string;
  discord?: string;
  museWebhook?: string;
}): void {
  if (options.urgent === undefined)
    delete process.env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG];
  else process.env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG] = options.urgent;
  if (options.muse === undefined)
    delete process.env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG];
  else process.env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG] = options.muse;
  if (options.discord === undefined)
    delete process.env[SUPPORT_INBOX_DISCORD_WEBHOOK_ENV];
  else process.env[SUPPORT_INBOX_DISCORD_WEBHOOK_ENV] = options.discord;
  if (options.museWebhook === undefined)
    delete process.env[SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV];
  else
    process.env[SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV] = options.museWebhook;
}

function hex(char: string): string {
  return char.repeat(64);
}

function makeFetchMock() {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const parsed =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      calls.push({ url, body: parsed });
      return new Response(null, { status: 204 });
    }
  );
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

async function seedState(
  t: ReturnType<typeof convexTest>,
  shadowStartedAt: number,
  lastDigestWindowEnd?: number
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("supportInboxShadowState", {
      key: "default",
      shadowStartedAt,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
      ...(lastDigestWindowEnd !== undefined ? { lastDigestWindowEnd } : {}),
      createdAt: shadowStartedAt,
      updatedAt: shadowStartedAt,
    });
  });
}

async function seedMessage(
  t: ReturnType<typeof convexTest>,
  overrides: Partial<{
    emailIdHash: string;
    groupKey: string;
    sender: string;
    subject: string;
    receivedAt: number;
    firstSeenAt: number;
    priority: "P1" | "P2" | "P3" | "P4";
    urgent: boolean;
    quarantined: boolean;
    signalCode: string;
    retainUntil: number;
  }> = {}
): Promise<void> {
  const now = Date.now();
  await t.run(async (ctx) => {
    await ctx.db.insert("supportInboxMessages", {
      emailIdHash: overrides.emailIdHash ?? hex("a"),
      groupKey: overrides.groupKey ?? hex("b"),
      sender: overrides.sender ?? "student@example.test",
      subject: overrides.subject ?? "Help with billing",
      receivedAt: overrides.receivedAt ?? now - 1_000,
      firstSeenAt: overrides.firstSeenAt ?? now - 1_000,
      priority: overrides.priority ?? "P3",
      urgent: overrides.urgent ?? false,
      quarantined: overrides.quarantined ?? false,
      signalCode: overrides.signalCode ?? "general",
      retainUntil: overrides.retainUntil ?? now + 90 * 24 * 60 * 60 * 1000,
      createdAt: now - 1_000,
    });
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreEnv(SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG, originalEnv.urgent);
  restoreEnv(SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG, originalEnv.muse);
  restoreEnv(SUPPORT_INBOX_DISCORD_WEBHOOK_ENV, originalEnv.discord);
  restoreEnv(
    SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV,
    originalEnv.museWebhook
  );
  restoreEnv("CONVEX_HTTP_KEY", originalEnv.httpKey);
  delete process.env[SUPPORT_INBOX_ALERTING_ENABLED_FLAG];
  vi.restoreAllMocks();
});

describe("support inbox shadow state and ingest idempotency", () => {
  test("ensure creates shadow state once and cannot be backdated via HTTP body/clock", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-q55";
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-q55",
    };
    const before = Date.now();
    expect(
      (
        await t.fetch("/support-inbox/shadow/ensure", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).status
    ).toBe(401);

    const first = await t.fetch("/support-inbox/shadow/ensure", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ now: 1, shadowStartedAt: 1 }),
    });
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      created: boolean;
      shadowStartedAt: number;
    };
    expect(firstBody.created).toBe(true);
    expect(firstBody.shadowStartedAt).toBeGreaterThanOrEqual(before);
    expect(firstBody.shadowStartedAt).toBeLessThan(2_000_000_000_000);

    const second = await t.fetch("/support-inbox/shadow/ensure", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        now: 1,
        shadowStartedAt: 1,
        override: true,
      }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      created: boolean;
      shadowStartedAt: number;
    };
    expect(secondBody.created).toBe(false);
    expect(secondBody.shadowStartedAt).toBe(firstBody.shadowStartedAt);
    const state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.shadowStartedAt).toBe(firstBody.shadowStartedAt);
  });

  test("ingest dedupes by Resend email hash, keeps monotonic watermark, handles out-of-order/boundary and sanitizes metadata", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.supportInboxShadow.ensureSupportInboxShadowState,
      {}
    );
    const mail = {
      emailIdHash: hex("a"),
      groupKey: hex("1"),
      sender: "Alice <alice@example.test>",
      subject: "Re: Hello <b>x</b> https://example.test @everyone",
      receivedAt: 1_000,
      priority: "P2" as const,
      urgent: false,
      quarantined: false,
      signalCode: "billing_refund",
    };
    const boundary = {
      ...mail,
      emailIdHash: hex("b"),
      receivedAt: 1_000,
      subject: "Same timestamp boundary",
    };
    const first = await t.mutation(
      internal.supportInboxShadow.ingestSupportInboxMessages,
      { messages: [mail, boundary] }
    );
    expect(first).toMatchObject({ inserted: 2, duplicates: 0 });
    expect(first.lastReceivedAt).toBe(1_000);
    expect(first.lastEmailIdHash).toBe(hex("b"));

    const replay = await t.mutation(
      internal.supportInboxShadow.ingestSupportInboxMessages,
      { messages: [mail, boundary] }
    );
    expect(replay).toMatchObject({ inserted: 0, duplicates: 2 });
    expect(replay.lastReceivedAt).toBe(1_000);
    expect(replay.lastEmailIdHash).toBe(hex("b"));

    // Out-of-order older unseen message is processed, but watermark never moves backwards.
    const older = {
      ...mail,
      emailIdHash: hex("0"),
      groupKey: hex("2"),
      receivedAt: 500,
    };
    const outOfOrder = await t.mutation(
      internal.supportInboxShadow.ingestSupportInboxMessages,
      { messages: [older] }
    );
    expect(outOfOrder).toMatchObject({ inserted: 1, duplicates: 0 });
    expect(outOfOrder.lastReceivedAt).toBe(1_000);
    expect(outOfOrder.lastEmailIdHash).toBe(hex("b"));

    const stored = await t.run(async (ctx) =>
      ctx.db.query("supportInboxMessages").collect()
    );
    expect(stored).toHaveLength(3);
    const serialized = JSON.stringify(stored);
    expect(serialized).not.toContain("https://example.test");
    expect(serialized).not.toContain("@everyone");
    const firstRow = stored.find((row) => row.emailIdHash === hex("a"));
    expect(firstRow?.sender).toBe("alice@example.test");
    expect(firstRow?.subject).toContain("[url]");
    expect(firstRow?.subject).toContain("[mention]");

    const state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.lastReceivedAt).toBe(1_000);
    expect(state?.lastEmailIdHash).toBe(hex("b"));
  });

  test("retention purge deletes only expired minimal metadata rows", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    await seedMessage(t, {
      emailIdHash: hex("e"),
      retainUntil: now - 1,
    });
    await seedMessage(t, {
      emailIdHash: hex("f"),
      retainUntil: now + 24 * 60 * 60 * 1000,
    });
    const result = await t.mutation(
      internal.supportInboxShadow.purgeExpiredSupportInboxMessages,
      {}
    );
    expect(result.deleted).toBe(1);
    const remaining = await t.run(async (ctx) =>
      ctx.db.query("supportInboxMessages").collect()
    );
    expect(remaining.map((row) => row.emailIdHash)).toEqual([hex("f")]);
  });

  test("poll-state endpoint requires auth, validates opaque ids, persists, and clears cursors", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-q55";
    await t.mutation(
      internal.supportInboxShadow.ensureSupportInboxShadowState,
      {}
    );
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-q55",
    };
    expect(
      (
        await t.fetch("/support-inbox/shadow/poll-state", {
          method: "POST",
          body: JSON.stringify({ newestSeenId: "resend-1", pollCursor: null }),
        })
      ).status
    ).toBe(401);
    for (const badBody of [
      { newestSeenId: "../bad", pollCursor: null },
      { newestSeenId: "resend-1", pollCursor: "x".repeat(201) },
      { newestSeenId: "resend-1" },
    ]) {
      const response = await t.fetch("/support-inbox/shadow/poll-state", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(badBody),
      });
      expect(response.status).toBe(400);
    }
    const saved = await t.fetch("/support-inbox/shadow/poll-state", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        newestSeenId: "resend-1",
        pollCursor: "resend-2",
      }),
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      updated: true,
      newestSeenId: "resend-1",
      pollCursor: "resend-2",
    });
    let state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.newestSeenId).toBe("resend-1");
    expect(state?.pollCursor).toBe("resend-2");

    const cleared = await t.fetch("/support-inbox/shadow/poll-state", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ newestSeenId: "resend-1", pollCursor: null }),
    });
    expect(cleared.status).toBe(200);
    state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.newestSeenId).toBe("resend-1");
    expect(state?.pollCursor).toBeNull();
  });

  test("HTTP ingest requires auth, validates metadata shape, and ignores raw body fields", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-q55";
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-q55",
    };
    const validMessage = {
      emailIdHash: hex("c"),
      groupKey: hex("d"),
      sender: "student@example.test",
      subject: "Hello",
      receivedAt: 2_000,
      priority: "P3",
      urgent: false,
      quarantined: false,
      signalCode: "general",
      text: "RAW_BODY_MUST_BE_IGNORED",
      html: "<p>RAW_HTML_MUST_BE_IGNORED</p>",
      attachments: ["raw"],
      now: 1,
    };
    expect(
      (
        await t.fetch("/support-inbox/shadow/ingest", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: [validMessage] }),
        })
      ).status
    ).toBe(401);
    expect(
      (
        await t.fetch("/support-inbox/shadow/ingest", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ messages: [{ ...validMessage, priority: "P9" }] }),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await t.fetch("/support-inbox/shadow/ingest", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ messages: [{ ...validMessage, emailIdHash: "bad" }] }),
        })
      ).status
    ).toBe(400);
    expect(
      (
        await t.fetch("/support-inbox/shadow/ingest", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ messages: Array(101).fill(validMessage) }),
        })
      ).status
    ).toBe(400);

    const ok = await t.fetch("/support-inbox/shadow/ingest", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ messages: [validMessage] }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ inserted: 1, duplicates: 0 });
    const stored = await t.run(async (ctx) =>
      ctx.db.query("supportInboxMessages").collect()
    );
    expect(stored).toHaveLength(1);
    const serialized = JSON.stringify(stored[0]);
    expect(serialized).not.toContain("RAW_BODY_MUST_BE_IGNORED");
    expect(serialized).not.toContain("RAW_HTML_MUST_BE_IGNORED");
    expect(stored[0].receivedAt).toBe(2_000);

    expect(
      (
        await t.fetch("/support-inbox/shadow/filter-unseen", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ emailIdHashes: [hex("c")] }),
        })
      ).status
    ).toBe(401);
    expect(
      (
        await t.fetch("/support-inbox/shadow/filter-unseen", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ emailIdHashes: ["bad"] }),
        })
      ).status
    ).toBe(400);
    const filterResponse = await t.fetch(
      "/support-inbox/shadow/filter-unseen",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ emailIdHashes: [hex("c"), hex("d")] }),
      }
    );
    expect(filterResponse.status).toBe(200);
    expect(await filterResponse.json()).toEqual({ unseen: [hex("d")] });

    expect(
      (
        await t.fetch("/support-inbox/shadow/mark-ignored", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ emailIdHashes: [hex("d")] }),
        })
      ).status
    ).toBe(401);
    expect(
      (
        await t.fetch("/support-inbox/shadow/mark-ignored", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ emailIdHashes: ["bad"] }),
        })
      ).status
    ).toBe(400);
    const markIgnored = await t.fetch("/support-inbox/shadow/mark-ignored", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ emailIdHashes: [hex("d")] }),
    });
    expect(markIgnored.status).toBe(200);
    expect(await markIgnored.json()).toEqual({ inserted: 1, duplicates: 0 });
    const filterAfter = await t.fetch("/support-inbox/shadow/filter-unseen", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ emailIdHashes: [hex("c"), hex("d")] }),
    });
    expect(filterAfter.status).toBe(200);
    expect(await filterAfter.json()).toEqual({ unseen: [] });
    const ignoredRows = await t.run(async (ctx) =>
      ctx.db.query("supportInboxIgnoredEmails").collect()
    );
    expect(ignoredRows).toHaveLength(1);
    expect(JSON.stringify(ignoredRows)).not.toContain("RAW_");
  });

  test("purge removes expired support-inbox alert copies and day runs while keeping fresh/unrelated rows", async () => {
    const t = convexTest(schema, modules);
    const now = Date.now();
    const old = now - 91 * 24 * 60 * 60 * 1000;
    await t.run(async (ctx) => {
      await ctx.db.insert("opsAlerts", {
        severity: "critical",
        event: SUPPORT_INBOX_URGENT_EVENT,
        dedupeKey: "support-inbox:urgent:old",
        message: "old copy",
        delivered: true,
        createdAt: old,
      });
      await ctx.db.insert("opsAlerts", {
        severity: "critical",
        event: SUPPORT_INBOX_URGENT_EVENT,
        dedupeKey: "support-inbox:urgent:fresh",
        message: "fresh copy",
        delivered: true,
        createdAt: now,
      });
      await ctx.db.insert("opsAlerts", {
        severity: "warning",
        event: "unrelated.event",
        dedupeKey: "unrelated",
        message: "keep me",
        delivered: true,
        createdAt: old,
      });
      await ctx.db.insert("supportInboxAlertRuns", {
        key: "support-inbox:muse-digest:old",
        kind: "muse_digest",
        status: "delivered",
        attempts: 1,
        createdAt: old,
        updatedAt: old,
      });
      await ctx.db.insert("supportInboxAlertRuns", {
        key: "support-inbox:muse-digest:fresh",
        kind: "muse_digest",
        status: "delivered",
        attempts: 1,
        createdAt: now,
        updatedAt: now,
      });
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash: hex("1"),
        firstSeenAt: old,
        retainUntil: old,
        createdAt: old,
      });
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash: hex("2"),
        firstSeenAt: now,
        retainUntil: now + 90 * 24 * 60 * 60 * 1000,
        createdAt: now,
      });
    });
    const result = await t.mutation(
      internal.supportInboxShadow.purgeExpiredSupportInboxMessages,
      {}
    );
    expect(result).toMatchObject({
      deleted: 3,
      deletedAlerts: 1,
      deletedRuns: 1,
      deletedIgnored: 1,
    });
    const alerts = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alerts.map((row) => row.event).sort()).toEqual([
      "support_inbox.urgent",
      "unrelated.event",
    ]);
    const runs = await t.run(async (ctx) =>
      ctx.db.query("supportInboxAlertRuns").collect()
    );
    expect(runs.map((row) => row.key)).toEqual([
      "support-inbox:muse-digest:fresh",
    ]);
  });
});

describe("support inbox gated digest + urgent Discord + Muse seam", () => {
  test("default-off flags do nothing, create no state, make no fetch/alert rows, and HTTP body/now is ignored", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-q55";
    setDigestEnv({});
    const { fetchMock } = makeFetchMock();
    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary).toMatchObject({
      skipped: true,
      reason: "disabled",
      urgentFlagEnabled: false,
      museFlagEnabled: false,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.query(internal.supportInboxShadow.getSupportInboxShadowState, {})
    ).toBeNull();
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(0);
    expect(
      await t.run(async (ctx) => ctx.db.query("supportInboxAlertRuns").collect())
    ).toHaveLength(0);

    const urgentAction = await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    );
    expect(urgentAction).toMatchObject({
      skipped: true,
      reason: "disabled",
      urgent: { attempted: 0, sent: 0 },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.query(internal.supportInboxShadow.getSupportInboxShadowState, {})
    ).toBeNull();

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-q55",
    };
    expect(
      (
        await t.fetch("/support-inbox/urgent/run", {
          method: "POST",
          body: JSON.stringify({ now: 1 }),
        })
      ).status
    ).toBe(401);
    const urgentResponse = await t.fetch("/support-inbox/urgent/run", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ now: 1, shadowStartedAt: 1 }),
    });
    expect(urgentResponse.status).toBe(200);
    expect(await urgentResponse.json()).toMatchObject({
      skipped: true,
      reason: "disabled",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.query(internal.supportInboxShadow.getSupportInboxShadowState, {})
    ).toBeNull();

    expect(
      (
        await t.fetch("/support-inbox/digest/run", {
          method: "POST",
          body: JSON.stringify({ now: 1 }),
        })
      ).status
    ).toBe(401);
    const response = await t.fetch("/support-inbox/digest/run", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        now: 1,
        shadowStartedAt: 1,
        SUPPORT_INBOX_SKIP_SHADOW: "true",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      skipped: true,
      reason: "disabled",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.query(internal.supportInboxShadow.getSupportInboxShadowState, {})
    ).toBeNull();
  });

  test("retention cleanup runs even while delivery flags are off", async () => {
    const t = convexTest(schema, modules);
    process.env.CONVEX_HTTP_KEY = "test-http-key-q55";
    setDigestEnv({});
    const now = Date.now();
    const old = now - 91 * 24 * 60 * 60 * 1000;
    await t.run(async (ctx) => {
      await ctx.db.insert("supportInboxMessages", {
        emailIdHash: hex("a"),
        groupKey: hex("b"),
        sender: "student@example.test",
        subject: "Old message",
        receivedAt: old,
        firstSeenAt: old,
        priority: "P3",
        urgent: false,
        quarantined: false,
        signalCode: "general",
        retainUntil: now - 1,
        createdAt: old,
      });
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash: hex("c"),
        firstSeenAt: old,
        retainUntil: now - 1,
        createdAt: old,
      });
      await ctx.db.insert("opsAlerts", {
        severity: "critical",
        event: SUPPORT_INBOX_URGENT_EVENT,
        dedupeKey: "support-inbox:urgent:old",
        message: "old copy",
        delivered: true,
        createdAt: old,
      });
      await ctx.db.insert("supportInboxAlertRuns", {
        key: "support-inbox:muse-digest:old",
        kind: "muse_digest",
        status: "delivered",
        attempts: 1,
        createdAt: old,
        updatedAt: old,
      });
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash: hex("d"),
        firstSeenAt: old,
        retainUntil: now - 1,
        createdAt: old,
      });
    });

    const urgent = await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    );
    expect(urgent).toMatchObject({
      skipped: true,
      reason: "disabled",
      purgedExpired: 5,
    });
    expect(
      await t.run(async (ctx) => ({
        messages: (await ctx.db.query("supportInboxMessages").collect()).length,
        ignored: (
          await ctx.db.query("supportInboxIgnoredEmails").collect()
        ).length,
        alerts: (await ctx.db.query("opsAlerts").collect()).length,
        runs: (await ctx.db.query("supportInboxAlertRuns").collect()).length,
      }))
    ).toEqual({ messages: 0, ignored: 0, alerts: 0, runs: 0 });

    await t.run(async (ctx) => {
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash: hex("e"),
        firstSeenAt: old,
        retainUntil: now - 1,
        createdAt: old,
      });
    });
    const digest = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(digest).toMatchObject({
      skipped: true,
      reason: "disabled",
      purgedExpired: 1,
    });
    expect(
      await t.run(
        async (ctx) =>
          (await ctx.db.query("supportInboxIgnoredEmails").collect()).length
      )
    ).toBe(0);
    expect(
      await t.query(internal.supportInboxShadow.getSupportInboxShadowState, {})
    ).toBeNull();
  });

  test("during 7-day shadow even exact-true flags do not send Discord or Muse; preview only", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      muse: "true",
      discord: "https://discord.example/webhook",
      museWebhook: "https://muse.example/webhook",
    });
    const { fetchMock } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS + 60_000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "legal@example.test",
      subject: "Legal action needed https://evil.example @everyone",
      receivedAt: now - 1_000,
      priority: "P1",
      urgent: true,
      signalCode: "legal_privacy",
    });
    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.shadowComplete).toBe(false);
    expect(summary.shadowStartedAt).toBe(now - SUPPORT_INBOX_SHADOW_MS + 60_000);
    expect(summary.urgentAllowed).toBe(false);
    expect(summary.museAllowed).toBe(false);
    expect(summary.urgentReason).toBe("shadow_incomplete");
    expect(summary.museReason).toBe("shadow_incomplete");
    expect(summary.urgent.heldDuringShadow).toBe(1);
    expect(summary.urgent.attempted).toBe(0);
    expect(summary.urgent.sent).toBe(0);
    expect(summary.muse.attempted).toBe(false);
    expect(summary.muse.delivered).toBe(false);
    expect(summary.preview.digest).toContain("legal@example.test");
    expect(summary.preview.digest).toContain("P1");
    expect(summary.preview.digest).toContain("digest-only");
    expect(summary.preview.digest).not.toContain("https://evil.example");
    expect(summary.preview.digest).not.toContain("@everyone");
    expect(summary.preview.firstUrgent).toContain("Reason: legal_privacy");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(0);
    expect(
      await t.run(async (ctx) => ctx.db.query("supportInboxAlertRuns").collect())
    ).toHaveLength(0);
  });

  test("after full 7 days with exact flags sends sanitized Muse digest + urgent Discord once per day and dedupes replay", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      muse: "true",
      discord: "https://discord.example/webhook",
      museWebhook: "https://muse.example/webhook",
    });
    const { fetchMock, calls } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "legal@example.test",
      subject: "Legal action needed https://evil.example @everyone",
      receivedAt: now - 1_000,
      priority: "P1",
      urgent: true,
      signalCode: "legal_privacy",
    });
    await seedMessage(t, {
      emailIdHash: hex("b"),
      groupKey: hex("d"),
      sender: "student@example.test",
      subject: "Invoice question",
      receivedAt: now - 2_000,
      priority: "P2",
      urgent: false,
      signalCode: "billing_refund",
    });

    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.shadowComplete).toBe(true);
    expect(summary.urgentAllowed).toBe(true);
    expect(summary.museAllowed).toBe(true);
    expect(summary.muse).toMatchObject({
      allowed: true,
      attempted: true,
      delivered: true,
      deduped: false,
    });
    expect(summary.urgent).toMatchObject({
      allowed: true,
      eligible: 1,
      attempted: 1,
      sent: 1,
      failed: 0,
      deduped: 0,
      capped: 0,
      noWebhook: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(calls.map((call) => call.url).sort()).toEqual([
      "https://discord.example/webhook",
      "https://muse.example/webhook",
    ]);
    const museCall = calls.find((call) => call.url.includes("muse.example"));
    const discordCall = calls.find((call) => call.url.includes("discord.example"));
    expect(museCall?.body.allowed_mentions).toEqual({ parse: [] });
    expect(discordCall?.body.allowed_mentions).toEqual({ parse: [] });
    const museContent = String(museCall?.body.content);
    const discordContent = String(discordCall?.body.content);
    expect(museContent).toContain("SUPPORT INBOX SHADOW DIGEST");
    expect(museContent).toContain("Legal action needed");
    expect(museContent).toContain("student@example.test");
    expect(museContent).not.toContain("https://evil.example");
    expect(museContent).not.toContain("@everyone");
    expect(discordContent).toContain("SUPPORT INBOX URGENT");
    expect(discordContent).toContain("legal@example.test");
    expect(discordContent).toContain("Reason: legal_privacy");
    expect(discordContent).toContain("no body content");
    expect(discordContent).not.toContain("@everyone");
    expect(discordContent).not.toContain("<@");
    expect(discordContent).not.toContain("https://evil.example");

    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows).toHaveLength(1);
    expect(alertRows[0]).toMatchObject({
      event: SUPPORT_INBOX_URGENT_EVENT,
      delivered: true,
      source: "convex:support-inbox-shadow",
    });
    expect(alertRows[0].message).not.toContain("@everyone");
    const serializedAlerts = JSON.stringify(alertRows);
    expect(serializedAlerts).not.toContain("https://evil.example");

    const runs = await t.run(async (ctx) =>
      ctx.db.query("supportInboxAlertRuns").collect()
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      kind: "muse_digest",
      status: "delivered",
      attempts: 1,
    });

    // Replaying the same day's digest is an idempotent no-op: no extra fetch/alert.
    const replay = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(replay.muse).toMatchObject({
      attempted: false,
      deduped: true,
      delivered: false,
    });
    expect(replay.urgent).toMatchObject({
      attempted: 0,
      deduped: 1,
      sent: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(1);
  });

  test("missing webhook/destination is undelivered with no fetch, not fail-open", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({ urgent: "true", muse: "true" });
    const { fetchMock } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "legal@example.test",
      subject: "Legal action needed",
      receivedAt: now - 1_000,
      priority: "P1",
      urgent: true,
      signalCode: "legal_privacy",
    });
    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.muse).toMatchObject({
      allowed: true,
      attempted: false,
      delivered: false,
      undelivered: true,
      reason: "destination_not_configured",
    });
    expect(summary.urgent).toMatchObject({
      allowed: true,
      eligible: 1,
      attempted: 0,
      sent: 0,
      noWebhook: 1,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(0);
    expect(
      await t.run(async (ctx) => ctx.db.query("supportInboxAlertRuns").collect())
    ).toHaveLength(0);
  });

  test("urgent hourly cap bounds alert volume across many groups", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      muse: "true",
      discord: "https://discord.example/webhook",
      museWebhook: "https://muse.example/webhook",
    });
    const { fetchMock } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    for (let index = 0; index < 12; index += 1) {
      await seedMessage(t, {
        emailIdHash: index.toString(16).padStart(64, "a").slice(0, 64),
        groupKey: index.toString(16).padStart(64, "c").slice(0, 64),
        sender: `urgent${index}@example.test`,
        subject: `Urgent issue ${index}`,
        receivedAt: now - 1_000 - index,
        priority: "P1",
        urgent: true,
        signalCode: "outage",
      });
    }
    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.urgent.eligible).toBe(12);
    expect(summary.urgent.attempted).toBe(10);
    expect(summary.urgent.sent).toBe(10);
    expect(summary.urgent.capped).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(11); // 1 Muse digest + 10 urgent
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(10);
  });

  test("standalone urgent action holds during shadow then sends promptly after 7d with dedupe", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      discord: "https://discord.example/webhook",
    });
    const { fetchMock } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS + 60_000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "outage@example.test",
      subject: "Checkout is down for every customer",
      receivedAt: now - 1_000,
      priority: "P1",
      urgent: true,
      signalCode: "outage",
    });
    const held = (await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    )) as {
      shadowComplete: boolean;
      urgent: { heldDuringShadow: number; attempted: number; sent: number };
    };
    expect(held.shadowComplete).toBe(false);
    expect(held.urgent).toMatchObject({
      heldDuringShadow: 1,
      attempted: 0,
      sent: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      await t.run(async (ctx) => ctx.db.query("opsAlerts").collect())
    ).toHaveLength(0);

    await t.run(async (ctx) => {
      const state = await ctx.db
        .query("supportInboxShadowState")
        .withIndex("by_key", (q) => q.eq("key", "default"))
        .first();
      if (!state) throw new Error("state missing");
      await ctx.db.patch(state._id, {
        shadowStartedAt: now - SUPPORT_INBOX_SHADOW_MS - 60_000,
      });
    });
    const sent = (await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    )) as {
      shadowComplete: boolean;
      urgent: { attempted: number; sent: number; deduped: number };
    };
    expect(sent.shadowComplete).toBe(true);
    expect(sent.urgent).toMatchObject({ attempted: 1, sent: 1, deduped: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const replay = (await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    )) as { urgent: { attempted: number; sent: number; deduped: number } };
    expect(replay.urgent).toMatchObject({ attempted: 0, deduped: 1, sent: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("failed urgent alert retries ahead of newer arrivals when hourly cap is full", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      discord: "https://discord.example/webhook",
    });
    const requests: Array<Record<string, unknown>> = [];
    let fetchCalls = 0;
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        fetchCalls += 1;
        if (typeof init?.body === "string") {
          requests.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(null, { status: fetchCalls === 1 ? 500 : 204 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    for (let index = 0; index < 10; index += 1) {
      await seedMessage(t, {
        emailIdHash: (index + 1).toString(16).padStart(64, "0"),
        groupKey: (index + 1).toString(16).padStart(64, "0"),
        sender: `urgent${index}@example.test`,
        subject: `Urgent issue ${index}`,
        receivedAt: now - 1_000 - index,
        priority: "P1",
        urgent: true,
        signalCode: "outage",
      });
    }
    const first = (await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    )) as {
      urgent: { attempted: number; sent: number; failed: number };
    };
    expect(first.urgent).toMatchObject({
      attempted: 10,
      sent: 9,
      failed: 1,
    });
    expect(fetchCalls).toBe(10);

    // A newer urgent message arrives while the failed alert still needs retry.
    await seedMessage(t, {
      emailIdHash: "b".repeat(64),
      groupKey: "b".repeat(64),
      sender: "urgent-new@example.test",
      subject: "Newer urgent issue",
      receivedAt: now - 1,
      priority: "P1",
      urgent: true,
      signalCode: "outage",
    });
    const second = (await t.action(
      internal.supportInboxShadow.runSupportInboxUrgentAlerts,
      {}
    )) as {
      urgent: {
        attempted: number;
        sent: number;
        failed: number;
        capped: number;
        deduped: number;
      };
    };
    expect(second.urgent).toMatchObject({
      attempted: 1,
      sent: 1,
      failed: 0,
      capped: 1,
      deduped: 9,
    });
    expect(fetchCalls).toBe(11);
    expect(String(requests[requests.length - 1]?.content)).toContain(
      "urgent0@example.test"
    );
    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows).toHaveLength(10);
    expect(alertRows.every((row) => row.delivered)).toBe(true);
  });

  test("late mail ingested after the previous digest cutoff is included in the next digest", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      muse: "true",
      museWebhook: "https://muse.example/webhook",
    });
    const { fetchMock } = makeFetchMock();
    const base = Date.now();
    await seedState(t, base - SUPPORT_INBOX_SHADOW_MS - 60_000, base - 24 * 60 * 60 * 1000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "late@example.test",
      subject: "Late-arriving invoice question",
      receivedAt: base - 24 * 60 * 60 * 1000 - 60_000,
      firstSeenAt: base - 1_000,
      priority: "P2",
      urgent: false,
      signalCode: "billing_refund",
    });
    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.shadowComplete).toBe(true);
    expect(summary.grouping.totalMessages).toBe(1);
    expect(summary.grouping.groups[0]?.subject).toBe(
      "Late-arriving invoice question"
    );
    expect(summary.muse).toMatchObject({ attempted: true, delivered: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.lastDigestWindowEnd).toBeGreaterThan(
      base - 24 * 60 * 60 * 1000
    );
  });

  test("failed Muse digest delivery can retry same day while completed day dedupes, and stale claims expire", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      muse: "true",
      museWebhook: "https://muse.example/webhook",
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    await seedMessage(t, {
      emailIdHash: hex("a"),
      groupKey: hex("c"),
      sender: "student@example.test",
      subject: "Normal question",
      receivedAt: now - 1_000,
      priority: "P3",
      urgent: false,
      signalCode: "general",
    });

    const first = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(first.muse).toMatchObject({
      attempted: true,
      delivered: false,
      undelivered: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const second = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(second.muse).toMatchObject({
      attempted: true,
      delivered: true,
      retried: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const runs = await t.run(async (ctx) =>
      ctx.db.query("supportInboxAlertRuns").collect()
    );
    expect(runs[0]).toMatchObject({
      status: "delivered",
      attempts: 2,
    });

    const third = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(third.muse).toMatchObject({
      attempted: false,
      deduped: true,
      delivered: false,
      inFlight: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Fresh claim is in-flight; stale claim lease can be taken over.
    // Use the next UTC day so this claim cannot collide with the delivered
    // row the digest action wrote above for the current UTC day.
    const day = new Date(Date.now() + 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const claim1 = await t.mutation(
      internal.supportInboxShadow.claimSupportInboxMuseDigestRun,
      { now: Date.now(), day }
    );
    expect(claim1).toMatchObject({ claimed: true });
    const claim2 = await t.mutation(
      internal.supportInboxShadow.claimSupportInboxMuseDigestRun,
      { now: Date.now(), day }
    );
    expect(claim2).toMatchObject({
      claimed: false,
      inFlight: true,
      deduped: false,
    });
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("supportInboxAlertRuns")
        .withIndex("by_key", (q) =>
          q.eq("key", `support-inbox:muse-digest:${day}`)
        )
        .first();
      if (!row) throw new Error("run missing");
      await ctx.db.patch(row._id, { updatedAt: Date.now() - 10 * 60 * 1000 });
    });
    const claim3 = await t.mutation(
      internal.supportInboxShadow.claimSupportInboxMuseDigestRun,
      { now: Date.now(), day }
    );
    expect(claim3).toMatchObject({
      claimed: true,
      previousStatus: "claimed",
    });
  });

  test("21 urgent groups drain across polls without starvation or duplicate alerts", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      urgent: "true",
      discord: "https://discord.example/webhook",
    });
    const { fetchMock, calls } = makeFetchMock();
    const now = Date.now();
    await seedState(t, now - SUPPORT_INBOX_SHADOW_MS - 60_000);
    for (let index = 0; index < 21; index += 1) {
      await seedMessage(t, {
        emailIdHash: (index + 1).toString(16).padStart(64, "0"),
        groupKey: (index + 1).toString(16).padStart(64, "c"),
        sender: `urgent${index}@example.test`,
        subject: `Urgent issue ${index}`,
        receivedAt: now - 1_000 - index,
        priority: "P1",
        urgent: true,
        signalCode: "outage",
      });
    }
    const run = () =>
      t.action(internal.supportInboxShadow.runSupportInboxUrgentAlerts, {}) as Promise<{
        urgent: {
          eligible: number;
          attempted: number;
          sent: number;
          failed: number;
          deduped: number;
          capped: number;
          disabled: number;
          windowIncomplete: boolean;
        };
      }>;
    const rollHourBack = async (): Promise<void> => {
      await t.run(async (ctx) => {
        const rows = await ctx.db.query("opsAlerts").collect();
        const old = Date.now() - 2 * 60 * 60 * 1000;
        for (const row of rows) {
          await ctx.db.patch(row._id, { createdAt: old });
        }
      });
    };

    const first = await run();
    expect(first.urgent).toMatchObject({
      eligible: 21,
      attempted: 10,
      sent: 10,
      failed: 0,
      capped: 11,
      windowIncomplete: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(10);

    // Same-hour replay skips delivered groups without consuming the per-run
    // allowance and without sending duplicates.
    const second = await run();
    expect(second.urgent).toMatchObject({
      attempted: 0,
      sent: 0,
      deduped: 10,
      capped: 11,
    });
    expect(fetchMock).toHaveBeenCalledTimes(10);

    await rollHourBack();
    const third = await run();
    expect(third.urgent).toMatchObject({
      attempted: 10,
      sent: 10,
      deduped: 10,
      capped: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(20);

    await rollHourBack();
    const fourth = await run();
    expect(fourth.urgent).toMatchObject({
      attempted: 1,
      sent: 1,
      deduped: 20,
      capped: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(21);

    const sentSenders = calls.map((call) => {
      const content = String(call.body.content);
      return /Sender: ([^\n]+)/.exec(content)?.[1] ?? "";
    });
    expect(new Set(sentSenders).size).toBe(21);
    expect(sentSenders).toContain("urgent20@example.test");
    const alertRows = await t.run(async (ctx) =>
      ctx.db.query("opsAlerts").collect()
    );
    expect(alertRows).toHaveLength(21);
    expect(alertRows.every((row) => row.delivered)).toBe(true);
    expect(new Set(alertRows.map((row) => row.entityId)).size).toBe(21);
  });

  test("digest paginates >500-message window, includes oldest, and preserves cutoff across failed retry", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      muse: "true",
      museWebhook: "https://muse.example/webhook",
    });
    let calls = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        calls += 1;
        if (typeof init?.body === "string") {
          bodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
        return new Response(null, { status: calls === 1 ? 500 : 204 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const base = Date.now();
    await seedState(t, base - SUPPORT_INBOX_SHADOW_MS - 60_000);
    await t.run(async (ctx) => {
      for (let index = 0; index < 501; index += 1) {
        const oldest = index === 0;
        await ctx.db.insert("supportInboxMessages", {
          emailIdHash: (index + 1).toString(16).padStart(64, "0"),
          groupKey: oldest ? "f".repeat(64) : "e".repeat(64),
          sender: oldest ? "oldest@example.test" : "noise@example.test",
          subject: oldest ? "Oldest busy digest message" : "Convex noise",
          receivedAt: base - 60_000 - index,
          firstSeenAt: base - 1_000,
          priority: oldest ? "P1" : "P4",
          urgent: false,
          quarantined: false,
          signalCode: oldest ? "outage" : "general",
          retainUntil: base + 90 * 24 * 60 * 60 * 1000,
          createdAt: base - 1_000,
        });
      }
    });

    const first = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(first.windowComplete).toBe(true);
    expect(first.pagesScanned).toBe(2);
    expect(first.grouping.totalMessages).toBe(501);
    expect(first.grouping.totalGroups).toBe(2);
    expect(first.muse).toMatchObject({
      attempted: true,
      delivered: false,
      undelivered: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(bodies[0]?.content)).toContain(
      "Messages: 501 received · 2 groups"
    );
    expect(String(bodies[0]?.content)).toContain(
      "Oldest busy digest message"
    );
    expect(first.preview.digest).toContain("Oldest busy digest message");
    const stateAfterFail = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(stateAfterFail?.lastDigestWindowEnd ?? null).toBeNull();

    const second = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(second.windowComplete).toBe(true);
    expect(second.pagesScanned).toBe(2);
    expect(second.grouping.totalMessages).toBe(501);
    expect(second.muse).toMatchObject({
      attempted: true,
      delivered: true,
      retried: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const stateAfterSuccess = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(stateAfterSuccess?.lastDigestWindowEnd).toBeGreaterThan(
      base - 1_000
    );
  });

  test("busy digest >1200 messages reports accurate totals and group omission while advancing cutoff", async () => {
    const t = convexTest(schema, modules);
    setDigestEnv({
      muse: "true",
      museWebhook: "https://muse.example/webhook",
    });
    const { fetchMock } = makeFetchMock();
    const base = Date.now();
    await seedState(t, base - SUPPORT_INBOX_SHADOW_MS - 60_000);
    await t.run(async (ctx) => {
      for (let index = 0; index < 1200; index += 1) {
        await ctx.db.insert("supportInboxMessages", {
          emailIdHash: (index + 1).toString(16).padStart(64, "0"),
          groupKey: (index + 1).toString(16).padStart(64, "0"),
          sender: `sender${index}@example.test`,
          subject: `Busy digest message ${index}`,
          receivedAt: base - 1_000 - index,
          firstSeenAt: base - 1_000,
          priority: "P4",
          urgent: false,
          quarantined: false,
          signalCode: "general",
          retainUntil: base + 90 * 24 * 60 * 60 * 1000,
          createdAt: base - 1_000,
        });
      }
    });

    const summary = (await t.action(
      internal.supportInboxShadow.runSupportInboxDigest,
      {}
    )) as SupportInboxDigestRunSummary;
    expect(summary.windowComplete).toBe(true);
    expect(summary.pagesScanned).toBe(3);
    expect(summary.grouping.totalMessages).toBe(1200);
    expect(summary.grouping.totalGroups).toBe(1200);
    expect(summary.grouping.groups).toHaveLength(50);
    expect(summary.grouping.omittedGroups).toBe(1150);
    expect(summary.muse).toMatchObject({
      attempted: true,
      delivered: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const content = String(summary.preview.digest);
    expect(content).toContain("Messages: 1200 received · 1200 groups · top 50 shown");
    expect(content).toContain("more group(s) omitted");
    const state = await t.query(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    expect(state?.lastDigestWindowEnd).toBeGreaterThan(base - 1_000);
  }, 20_000);
});
