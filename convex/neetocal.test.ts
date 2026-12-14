/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function eventArgs(overrides: Partial<{
  providerEventId: string;
  bodyHash: string;
  type: string;
  bookingSid: string;
}> = {}) {
  return {
    providerEventId: "evt_1",
    bodyHash: "hash_1",
    type: "booking_confirmed",
    bookingSid: "bk_1",
    receivedAt: 1_700_000_000_000,
    signatureValid: true,
    rawPayload: JSON.stringify({ event: "booking_confirmed" }),
    ...overrides,
  };
}

test("neetocal: records an event and dedupes by body hash", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(internal.neetocal.recordWebhookEvent, eventArgs());
  expect(first).toMatchObject({ duplicate: false, status: "received" });

  const second = await t.mutation(internal.neetocal.recordWebhookEvent, eventArgs());
  expect(second).toMatchObject({ duplicate: true, id: first.id });
});

test("neetocal: dedupes by provider event id even when the body hash differs", async () => {
  const t = convexTest(schema, modules);

  await t.mutation(internal.neetocal.recordWebhookEvent, eventArgs());
  const second = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({ bodyHash: "hash_2" })
  );

  expect(second).toMatchObject({ duplicate: true });
});

test("neetocal: marks processed/quarantined and reports health", async () => {
  const t = convexTest(schema, modules);
  const recorded = await t.mutation(internal.neetocal.recordWebhookEvent, eventArgs());

  await t.mutation(internal.neetocal.markWebhookEvent, {
    id: recorded.id,
    status: "quarantined",
    error: "unknown booking sid",
  });

  const row = await t.run(async (ctx) => await ctx.db.get(recorded.id));
  expect(row).toMatchObject({
    status: "quarantined",
    error: "unknown booking sid",
  });
  expect(row?.processedAt).toBeTypeOf("number");

  const health = await t.query(internal.neetocal.getWebhookHealth, {});
  expect(health.lastEvent).toMatchObject({
    id: recorded.id,
    status: "quarantined",
  });
  expect(health.recentQuarantinedCount).toBe(1);
  expect(health.recentQuarantinedCapped).toBe(false);
});

test("neetocal: listRecentWebhookEvents stays bounded", async () => {
  const t = convexTest(schema, modules);
  for (let i = 0; i < 3; i++) {
    await t.mutation(
      internal.neetocal.recordWebhookEvent,
      eventArgs({
        providerEventId: `evt_${i}`,
        bodyHash: `hash_${i}`,
        receivedAt: 1_700_000_000_000 + i,
      })
    );
  }

  const rows = await t.query(internal.neetocal.listRecentWebhookEvents, { limit: 2 });
  expect(rows).toHaveLength(2);
  expect(rows[0]?.receivedAt).toBe(1_700_000_000_002);
});
