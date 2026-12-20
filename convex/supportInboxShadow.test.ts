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
  shadowStartedAt: number
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("supportInboxShadowState", {
      key: "default",
      shadowStartedAt,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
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
      firstSeenAt: now - 1_000,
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

    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: "Bearer test-http-key-q55",
    };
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
});
