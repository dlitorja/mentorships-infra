/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("records an event once and dedupes the same provider event id", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(internal.webhookEvents.record, {
    provider: "stripe",
    providerEventId: "evt_1",
    type: "checkout.session.completed",
  });
  expect(first.duplicate).toBe(false);

  const second = await t.mutation(internal.webhookEvents.record, {
    provider: "stripe",
    providerEventId: "evt_1",
    type: "checkout.session.completed",
  });
  expect(second.duplicate).toBe(true);
  expect(second.id).toBe(first.id);
});

test("the same event id under different providers is recorded separately", async () => {
  const t = convexTest(schema, modules);

  const stripe = await t.mutation(internal.webhookEvents.record, {
    provider: "stripe",
    providerEventId: "shared_1",
    type: "checkout.session.completed",
  });
  const paypal = await t.mutation(internal.webhookEvents.record, {
    provider: "paypal",
    providerEventId: "shared_1",
    type: "PAYMENT.CAPTURE.COMPLETED",
  });

  expect(stripe.duplicate).toBe(false);
  expect(paypal.duplicate).toBe(false);
  expect(paypal.id).not.toBe(stripe.id);
});

test("markProcessed records the status and time", async () => {
  const t = convexTest(schema, modules);
  const recorded = await t.mutation(internal.webhookEvents.record, {
    provider: "stripe",
    providerEventId: "evt_2",
    type: "charge.refunded",
  });

  const result = await t.mutation(internal.webhookEvents.markProcessed, {
    id: recorded.id,
    status: "processed",
  });
  expect(result.updated).toBe(true);

  const row = await t.run((ctx) => ctx.db.get(recorded.id));
  expect(row?.status).toBe("processed");
  expect(row?.processedAt).toBeTypeOf("number");
});

test("dispatch failures are recorded with a summary", async () => {
  const t = convexTest(schema, modules);
  const recorded = await t.mutation(internal.webhookEvents.record, {
    provider: "paypal",
    providerEventId: "evt_3",
    type: "PAYMENT.CAPTURE.COMPLETED",
  });

  await t.mutation(internal.webhookEvents.markProcessed, {
    id: recorded.id,
    status: "dispatch_failed",
    errorSummary: "inngest unavailable",
  });

  const row = await t.run((ctx) => ctx.db.get(recorded.id));
  expect(row?.status).toBe("dispatch_failed");
  expect(row?.errorSummary).toBe("inngest unavailable");
});
