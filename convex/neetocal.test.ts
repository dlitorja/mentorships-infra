/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function eventArgs(overrides: Partial<{
  providerEventId: string;
  bodyHash: string;
  payloadFingerprint: string;
  type: string;
  bookingSid: string;
  receivedAt: number;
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

  const row = await t.run(async (ctx) => await ctx.db.get(first.id));
  expect(row?.rawPayloadRetainUntil).toBe(
    1_700_000_000_000 + 30 * 24 * 60 * 60 * 1000
  );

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

test("neetocal: dedupes reordered retry bodies by canonical payload fingerprint", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({
      providerEventId: "evt_fp_a",
      bodyHash: "raw_body_hash_a",
      payloadFingerprint: "canonical_fp_1",
    })
  );
  expect(first).toMatchObject({ duplicate: false, status: "received" });

  const reorderedRetry = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({
      providerEventId: "evt_fp_b",
      bodyHash: "raw_body_hash_b",
      payloadFingerprint: "canonical_fp_1",
    })
  );
  expect(reorderedRetry).toMatchObject({
    duplicate: true,
    id: first.id,
    status: "received",
  });

  const differentPayload = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({
      providerEventId: "evt_fp_c",
      bodyHash: "raw_body_hash_c",
      payloadFingerprint: "canonical_fp_2",
    })
  );
  expect(differentPayload).toMatchObject({ duplicate: false });
  const rows = await t.run(async (ctx) =>
    ctx.db.query("neetocalWebhookEvents").collect()
  );
  expect(rows).toHaveLength(2);
  expect(rows[0]?.payloadFingerprint).toBe("canonical_fp_1");
});

test("neetocal: purge keeps canonical payload fingerprint dedupe after raw body is gone", async () => {
  const t = convexTest(schema, modules);
  const receivedAt = 1_700_000_000_000;
  const first = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({
      providerEventId: "evt_purge_fp_a",
      bodyHash: "raw_purge_fp_a",
      payloadFingerprint: "canonical_fp_purge",
      receivedAt,
    })
  );
  const purge = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now: receivedAt + 31 * 24 * 60 * 60 * 1000,
  });
  expect(purge.purged).toBe(1);

  const retry = await t.mutation(internal.neetocal.recordWebhookEvent, eventArgs({
    providerEventId: "evt_purge_fp_b",
    bodyHash: "raw_purge_fp_b",
    payloadFingerprint: "canonical_fp_purge",
    receivedAt,
  }));
  expect(retry).toMatchObject({
    duplicate: true,
    id: first.id,
    status: "received",
  });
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

test("neetocal: purge clears expired raw payloads but keeps idempotency", async () => {
  const t = convexTest(schema, modules);
  const receivedAt = 1_700_000_000_000;
  const recorded = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({ receivedAt })
  );

  // Not yet due.
  const early = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now: receivedAt + 1_000,
  });
  expect(early.purged).toBe(0);

  const due = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now: receivedAt + 31 * 24 * 60 * 60 * 1000,
  });
  expect(due.purged).toBe(1);

  const row = await t.run(async (ctx) => await ctx.db.get(recorded.id));
  expect(row?.rawPayload).toBe("");
  expect(row?.rawPayloadPurgedAt).toBeTypeOf("number");
  expect(row?.rawPayloadRetainUntil).toBeUndefined();

  // The body hash still dedupes a redelivery after the payload is gone.
  const duplicate = await t.mutation(
    internal.neetocal.recordWebhookEvent,
    eventArgs({ receivedAt })
  );
  expect(duplicate).toMatchObject({ duplicate: true, id: recorded.id });
});

test("neetocal: purge advances past already-purged rows across batches", async () => {
  const t = convexTest(schema, modules);
  const receivedAt = 1_700_000_000_000;
  for (let i = 0; i < 3; i++) {
    await t.mutation(
      internal.neetocal.recordWebhookEvent,
      eventArgs({
        providerEventId: `evt_batch_${i}`,
        bodyHash: `hash_batch_${i}`,
        receivedAt: receivedAt + i,
      })
    );
  }

  const now = receivedAt + 31 * 24 * 60 * 60 * 1000;
  const first = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });
  const second = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });
  const third = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });
  const fourth = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });

  expect([first.purged, second.purged, third.purged, fourth.purged]).toEqual([
    1, 1, 1, 0,
  ]);
});

test("neetocal: a full purge batch schedules the next batch", async () => {
  const t = convexTest(schema, modules);
  const receivedAt = 1_700_000_000_000;
  for (let i = 0; i < 2; i++) {
    await t.mutation(
      internal.neetocal.recordWebhookEvent,
      eventArgs({
        providerEventId: `evt_drain_${i}`,
        bodyHash: `hash_drain_${i}`,
        receivedAt: receivedAt + i,
      })
    );
  }

  const now = receivedAt + 31 * 24 * 60 * 60 * 1000;
  const first = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });
  expect(first.purged).toBe(1);
  expect(first.scheduledMore).toBe(true);

  // Run the queued continuation rather than calling the mutation by hand,
  // so a dropped `runAfter` fails this test.
  vi.useFakeTimers();
  try {
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  } finally {
    vi.useRealTimers();
  }

  const rows = await t.run(async (ctx) =>
    ctx.db.query("neetocalWebhookEvents").collect()
  );
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.rawPayload === "")).toBe(true);

  const after = await t.mutation(internal.neetocal.purgeExpiredRawPayloads, {
    now,
    limit: 1,
  });
  expect(after.purged).toBe(0);
  expect(after.scheduledMore).toBe(false);
});
