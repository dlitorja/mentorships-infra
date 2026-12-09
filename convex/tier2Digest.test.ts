/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import {
  buildTier2DigestMessage,
  digestClock,
  TIER2_DIGEST_OWNER,
} from "./tier2Digest";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const originalFlag = process.env.TIER2_DIGEST_ENABLED;
const originalWebhook = process.env.ALERT_WEBHOOK_URL;

beforeEach(() => {
  delete process.env.TIER2_DIGEST_ENABLED;
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalFlag === undefined) delete process.env.TIER2_DIGEST_ENABLED;
  else process.env.TIER2_DIGEST_ENABLED = originalFlag;
  if (originalWebhook === undefined) delete process.env.ALERT_WEBHOOK_URL;
  else process.env.ALERT_WEBHOOK_URL = originalWebhook;
});

async function seedAlert(
  t: ReturnType<typeof convexTest>,
  row: {
    event: string;
    severity?: "critical" | "warning" | "info";
    createdAt: number;
    delivered?: boolean;
    deliveryError?: string;
    resolvedAt?: number;
  }
) {
  return await t.run((ctx) =>
    ctx.db.insert("opsAlerts", {
      severity: row.severity ?? "warning",
      event: row.event,
      dedupeKey: `${row.event}:${row.createdAt}`,
      message: `${row.event} happened`,
      delivered: row.delivered ?? true,
      ...(row.deliveryError ? { deliveryError: row.deliveryError } : {}),
      ...(row.resolvedAt ? { resolvedAt: row.resolvedAt } : {}),
      createdAt: row.createdAt,
    })
  );
}

// 2026-12-09T15:00:00Z is 09:00 in America/Chicago (CST).
const NINE_AM_CST = Date.parse("2026-12-09T15:00:00Z");
const NOW = NINE_AM_CST;

test("digestClock resolves 09:00 local in both CST and CDT", () => {
  expect(digestClock(NINE_AM_CST)).toEqual({ day: "2026-12-09", hour: 9 });
  // 2026-07-01T14:00:00Z is 09:00 CDT.
  expect(digestClock(Date.parse("2026-07-01T14:00:00Z"))).toEqual({
    day: "2026-07-01",
    hour: 9,
  });
});

test("collect groups unresolved warnings, drops resolved, counts Tier 1", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 3 * 60 * 60 * 1000,
  });
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 1000,
    delivered: false,
    deliveryError: "http_500",
  });
  await seedAlert(t, {
    event: "ratelimit.fail_open",
    createdAt: NOW - 2 * 60 * 60 * 1000,
  });
  // Resolved warnings are recovered work, not follow-up.
  await seedAlert(t, {
    event: "email.kajabi_inbox.auth",
    createdAt: NOW - 60 * 60 * 1000,
    resolvedAt: NOW - 30 * 60 * 1000,
  });
  // Tier 1 is context only.
  await seedAlert(t, {
    event: "fulfilment.failed",
    severity: "critical",
    createdAt: NOW - 5 * 60 * 1000,
  });
  // Outside the 24h window.
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 48 * 60 * 60 * 1000,
  });

  const summary = await t.query(
    internal.tier2Digest.collectTier2Digest,
    { now: NOW }
  );

  expect(summary.totalWarnings).toBe(3);
  expect(summary.tier1Count).toBe(1);
  expect(summary.tier2.map((group) => group.event)).toEqual([
    "email.refund.failed",
    "ratelimit.fail_open",
  ]);
  const refund = summary.tier2[0];
  expect(refund.count).toBe(2);
  // Newest row wins the delivery status.
  expect(refund.lastDelivered).toBe(false);
  expect(refund.lastDeliveryError).toBe("http_500");
});

test("the action posts at 09:00 local with the owner named and no mentions", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.purchase_confirmation.failed",
    createdAt: NOW - 60 * 60 * 1000,
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW,
  });

  expect(result).toMatchObject({
    skipped: false,
    totalWarnings: 1,
    delivered: true,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  expect(body.content).toContain("TIER 2 DIGEST");
  expect(body.content).toContain("email.purchase_confirmation.failed");
  expect(body.content).toContain(`Owner: ${TIER2_DIGEST_OWNER}`);
  expect(body.content).not.toContain("<@");
  expect(body.content).not.toContain("@everyone");
  expect(body.allowed_mentions).toEqual({ parse: [] });

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows.find((row) => row.event === "tier2.digest")?.delivered).toBe(
    true
  );
});

test("a second run in the same local day is deduped", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 60 * 1000,
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  await t.action(internal.tier2Digest.runTier2Digest, { now: NOW });
  const second = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW + 60 * 1000,
  });

  expect(second).toMatchObject({ skipped: false, deduped: true, delivered: false });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("the action is a no-op outside the 09:00 local hour", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 60 * 1000,
  });
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  // 2026-12-09T20:00:00Z is 14:00 CST.
  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: Date.parse("2026-12-09T20:00:00Z"),
  });

  expect(result).toMatchObject({ skipped: true, reason: "not_due" });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the action skips a day with no Tier 2 warnings", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "fulfilment.failed",
    severity: "critical",
    createdAt: NOW - 60 * 60 * 1000,
  });
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW,
  });

  expect(result).toMatchObject({
    skipped: true,
    reason: "no_tier2",
    tier1Count: 1,
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("TIER2_DIGEST_ENABLED=false disables the action", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 60 * 1000,
  });
  process.env.TIER2_DIGEST_ENABLED = "false";
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW,
  });

  expect(result).toMatchObject({ skipped: true, reason: "disabled" });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a missing webhook records the failure without throwing", async () => {
  const t = convexTest(schema, modules);
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 60 * 1000,
  });
  delete process.env.ALERT_WEBHOOK_URL;

  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW,
  });

  expect(result).toMatchObject({ skipped: false, delivered: false });
  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows.find((row) => row.event === "tier2.digest")?.deliveryError).toBe(
    "ALERT_WEBHOOK_URL not configured"
  );
});

test("reserves footer space when many events would overflow", () => {
  const tier2 = Array.from({ length: 40 }, (_, index) => ({
    event: `event.${index}.with.a.long.name`,
    count: 100 - index,
    oldestAt: NOW - 60 * 60 * 1000,
    newestAt: NOW,
    lastDelivered: false,
    lastDeliveryError: "http_500",
  }));
  const content = buildTier2DigestMessage({
    day: "2026-12-09",
    summary: {
      tier2,
      totalWarnings: 1234,
      tier1Count: 7,
      truncated: true,
      windowMs: 24 * 60 * 60 * 1000,
    },
    deployment: { environment: "convex", host: "example.convex.cloud" },
  });

  expect(content.length).toBeLessThanOrEqual(1900);
  expect(content).toMatch(/\+\d+ more event\(s\)/);
  // The footer must survive a busy incident.
  expect(content).toContain("Owner: Dee");
  expect(content).toContain("env: convex · example.convex.cloud");
  expect(content).toContain("lower bound");
});

test("a truncated scan posts a lower-bound notice instead of skipping", async () => {
  const t = convexTest(schema, modules);
  // The newest row is resolved, so a one-row scan finds no warnings. The scan
  // being truncated means older unresolved rows may exist: the digest must
  // still post rather than report "no Tier 2".
  await seedAlert(t, {
    event: "email.refund.failed",
    createdAt: NOW - 60 * 1000,
    resolvedAt: NOW - 30 * 1000,
  });
  await seedAlert(t, {
    event: "email.kajabi_inbox.auth",
    createdAt: NOW - 2 * 60 * 1000,
  });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.tier2Digest.runTier2Digest, {
    now: NOW,
    maxRows: 1,
  });

  expect(result).toMatchObject({
    skipped: false,
    totalWarnings: 0,
    delivered: true,
  });
  const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  expect(body.content).toContain("lower bound");
  expect(body.content).toContain("Owner: Dee");
});
