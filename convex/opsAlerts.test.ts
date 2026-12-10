/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("recordOpsAlert dedupes by key inside the window", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "critical",
    event: "fulfilment.failed",
    dedupeKey: "fulfilment.failed:orders_1",
    message: "Order paid but no pack",
  });
  expect(first.recorded).toBe(true);
  expect(first.deduped).toBe(false);

  // Only a delivered alert suppresses a repeat; mark this one delivered.
  await t.mutation(internal.opsAlerts.markOpsAlertDelivered, {
    id: first.alertId!,
    delivered: true,
  });

  const second = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "critical",
    event: "fulfilment.failed",
    dedupeKey: "fulfilment.failed:orders_1",
    message: "Order paid but no pack (retry)",
  });
  expect(second.recorded).toBe(false);
  expect(second.deduped).toBe(true);
  expect(second.alertId).toBe(first.alertId);

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(1);
});

test("an undelivered alert is retryable instead of deduped", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "stripe.invoice.payment_failed",
    dedupeKey: "stripe.invoice.payment_failed:in_1",
    message: "failed payment",
  });
  expect(first.recorded).toBe(true);

  await t.mutation(internal.opsAlerts.markOpsAlertDelivered, {
    id: first.alertId!,
    delivered: false,
    error: "timeout",
  });

  const retry = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "stripe.invoice.payment_failed",
    dedupeKey: "stripe.invoice.payment_failed:in_1",
    message: "failed payment",
  });
  expect(retry.recorded).toBe(true);
  expect(retry.deduped).toBe(false);
  expect(retry.alertId).toBe(first.alertId);

  // While that retry is in flight, a concurrent call must not post again.
  const overlapping = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "stripe.invoice.payment_failed",
    dedupeKey: "stripe.invoice.payment_failed:in_1",
    message: "failed payment",
  });
  expect(overlapping.recorded).toBe(false);
  expect(overlapping.deduped).toBe(false);
  expect(overlapping.inFlight).toBe(true);

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(1);
});

test("a different key records a second alert and delivery can be marked", async () => {
  const t = convexTest(schema, modules);

  const first = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "ratelimit.fail_open",
    dedupeKey: "ratelimit.fail_open:checkout",
    message: "redis unreachable",
  });
  await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "ratelimit.fail_open",
    dedupeKey: "ratelimit.fail_open:auth",
    message: "redis unreachable",
  });

  await t.mutation(internal.opsAlerts.markOpsAlertDelivered, {
    id: first.alertId!,
    delivered: true,
  });

  const delivered = await t.run((ctx) => ctx.db.get(first.alertId!));
  expect(delivered?.delivered).toBe(true);
  expect(delivered?.deliveredAt).toBeTypeOf("number");
  expect(delivered?.deliveryError).toBeUndefined();
});

test("the admin summary counts by event and reports the last fail-open", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });

  await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "ratelimit.fail_open",
    dedupeKey: "ratelimit.fail_open:checkout",
    message: "redis unreachable",
  });
  await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "critical",
    event: "fulfilment.failed",
    dedupeKey: "fulfilment.failed:orders_1",
    message: "no pack",
  });

  const summary = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.opsAlerts.getOpsAlertSummary, {});

  expect(summary.total).toBe(2);
  expect(summary.undelivered).toBe(2);
  expect(summary.byEvent["ratelimit.fail_open"]).toBe(1);
  expect(summary.byEvent["fulfilment.failed"]).toBe(1);
  expect(summary.lastRatelimitFailOpenAt).toBeTypeOf("number");
  expect(summary.recent).toHaveLength(2);
});

test("the summary counts the whole window, not just the newest 200", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
    for (let i = 0; i < 205; i += 1) {
      await ctx.db.insert("opsAlerts", {
        severity: "warning",
        event: i < 5 ? "ratelimit.fail_open" : "fulfilment.stuck",
        dedupeKey: `window-test:${i}`,
        message: "test",
        delivered: i >= 5,
        createdAt: Date.now() - i * 1000,
      });
    }
  });

  const summary = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.opsAlerts.getOpsAlertSummary, {});

  expect(summary.total).toBe(205);
  expect(summary.byEvent["ratelimit.fail_open"]).toBe(5);
  expect(summary.byEvent["fulfilment.stuck"]).toBe(200);
  expect(summary.undelivered).toBe(5);
  expect(summary.recent).toHaveLength(10);
});

test("the summary refuses a caller without the admin role", async () => {
  const t = convexTest(schema, modules);
  await expect(
    t.withIdentity({ subject: "user_student" }).query(api.opsAlerts.getOpsAlertSummary, {})
  ).rejects.toThrow(/Forbidden/);
});

test("the stuck-order probe selects unfinished paid orders past the window", async () => {
  const t = convexTest(schema, modules);
  const stuck = await t.run(async (ctx) =>
    ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "paypal",
      totalAmount: "20.00",
      currency: "usd",
      fulfilmentState: "failed",
      fulfilmentError: "Product missing",
    })
  );
  await t.run(async (ctx) =>
    ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "stripe",
      totalAmount: "20.00",
      currency: "usd",
      fulfilmentState: "done",
    })
  );
  await t.run(async (ctx) =>
    ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "stripe",
      totalAmount: "20.00",
      currency: "usd",
    })
  );

  const rows = await t.query(internal.orders.getStuckOrdersForAlert, {
    olderThanMs: 0,
  });

  expect(rows.map((row) => row.id)).toEqual([stuck]);
  expect(rows[0].fulfilmentError).toBe("Product missing");
});

test("resolving an alert key removes it from the active window", async () => {
  const t = convexTest(schema, modules);
  await t.run(async (ctx) => {
    await ctx.db.insert("users", {
      userId: "user_admin",
      clerkId: "user_admin",
      email: "admin@example.com",
      role: "admin",
    });
  });

  await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "email.refund.failed",
    dedupeKey: "email.refund.failed:payments_1",
    message: "receipt failed",
  });

  const resolved = await t.mutation(internal.opsAlerts.resolveOpsAlertByKey, {
    dedupeKey: "email.refund.failed:payments_1",
  });
  expect(resolved.resolved).toBe(1);

  const summary = await t
    .withIdentity({ subject: "user_admin" })
    .query(api.opsAlerts.getOpsAlertSummary, {});
  expect(summary.total).toBe(0);
  expect(summary.recent).toHaveLength(0);

  // A new failure after resolution must alert again, not stay deduped.
  const again = await t.mutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "email.refund.failed",
    dedupeKey: "email.refund.failed:payments_1",
    message: "receipt failed again",
  });
  expect(again.recorded).toBe(true);
});

test("resolving an unknown key is a no-op", async () => {
  const t = convexTest(schema, modules);
  const result = await t.mutation(internal.opsAlerts.resolveOpsAlertByKey, {
    dedupeKey: "email.refund.failed:missing",
  });
  expect(result.resolved).toBe(0);
});

test("a newly inserted alert claims delivery so overlapping calls do not double-post", async () => {
  const t = convexTest(schema, modules);
  const args = {
    severity: "warning" as const,
    event: "stripe.invoice.payment_failed",
    dedupeKey: "stripe.invoice.payment_failed:in_overlap",
    message: "failed payment",
  };

  const first = await t.mutation(internal.opsAlerts.recordOpsAlert, args);
  expect(first.recorded).toBe(true);

  // No delivery has been marked yet; the insert claim must already block a
  // concurrent caller from posting the same alert.
  const overlapping = await t.mutation(internal.opsAlerts.recordOpsAlert, args);
  expect(overlapping.recorded).toBe(false);
  expect(overlapping.deduped).toBe(false);
  expect(overlapping.inFlight).toBe(true);
  expect(overlapping.alertId).toBe(first.alertId);

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(1);
});

test("an interrupted delivery can be reclaimed after the claim expires", async () => {
  const t = convexTest(schema, modules);
  const args = {
    severity: "warning" as const,
    event: "stripe.invoice.payment_failed",
    dedupeKey: "stripe.invoice.payment_failed:in_interrupted",
    message: "failed payment",
  };

  const first = await t.mutation(internal.opsAlerts.recordOpsAlert, args);
  expect(first.recorded).toBe(true);

  // Simulate a worker that inserted the row and then died before delivery.
  await t.run(async (ctx) => {
    await ctx.db.patch(first.alertId!, {
      deliveryClaimedAt: Date.now() - 61 * 1000,
    });
  });

  const reclaimed = await t.mutation(internal.opsAlerts.recordOpsAlert, args);
  expect(reclaimed.recorded).toBe(true);
  expect(reclaimed.deduped).toBe(false);
  expect(reclaimed.alertId).toBe(first.alertId);
});
