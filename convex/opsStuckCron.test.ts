/// <reference types="vite/client" />
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import { convexDeploymentTag } from "./opsAlerts";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const originalFetch = global.fetch;
const originalFlag = process.env.OPS_STUCK_CRON_ENABLED;
const originalWebhook = process.env.ALERT_WEBHOOK_URL;

beforeEach(() => {
  process.env.OPS_STUCK_CRON_ENABLED = "true";
  process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
});

afterEach(() => {
  global.fetch = originalFetch;
  if (originalFlag === undefined) delete process.env.OPS_STUCK_CRON_ENABLED;
  else process.env.OPS_STUCK_CRON_ENABLED = originalFlag;
  if (originalWebhook === undefined) delete process.env.ALERT_WEBHOOK_URL;
  else process.env.ALERT_WEBHOOK_URL = originalWebhook;
});

async function seedStuckOrder(t: ReturnType<typeof convexTest>) {
  return await t.run(async (ctx) => {
    return await ctx.db.insert("orders", {
      userId: "user_buyer",
      status: "paid",
      provider: "paypal",
      totalAmount: "20.00",
      currency: "usd",
      fulfilmentState: "failed",
      fulfilmentError: "Product missing",
      fulfilmentUpdatedAt: Date.now() - 11 * 60 * 1000,
    });
  });
}

test("the Convex cron records and delivers one alert per stuck order", async () => {
  const t = convexTest(schema, modules);
  const orderId = await seedStuckOrder(t);
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.opsAlerts.runStuckFulfilmentAlert, {});

  expect(result).toMatchObject({ skipped: false, checked: 1, alerted: 1 });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0].event).toBe("fulfilment.stuck");
  expect(rows[0].entityId).toBe(orderId);
  expect(rows[0].delivered).toBe(true);

  // A second run inside the 24h window must not alert again.
  const second = await t.action(internal.opsAlerts.runStuckFulfilmentAlert, {});
  expect(second).toMatchObject({ checked: 1, alerted: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("the Convex cron is inert until the cutover flag is set", async () => {
  delete process.env.OPS_STUCK_CRON_ENABLED;
  const t = convexTest(schema, modules);
  await seedStuckOrder(t);
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  const result = await t.action(internal.opsAlerts.runStuckFulfilmentAlert, {});

  expect(result).toEqual({ skipped: true, checked: 0, alerted: 0 });
  expect(fetchMock).not.toHaveBeenCalled();
  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(0);
});

test("a missing webhook is recorded as undelivered, not lost", async () => {
  delete process.env.ALERT_WEBHOOK_URL;
  const t = convexTest(schema, modules);
  await seedStuckOrder(t);
  const fetchMock = vi.fn();
  global.fetch = fetchMock as unknown as typeof fetch;

  await t.action(internal.opsAlerts.runStuckFulfilmentAlert, {});

  const rows = await t.run((ctx) => ctx.db.query("opsAlerts").collect());
  expect(rows).toHaveLength(1);
  expect(rows[0].delivered).toBe(false);
  expect(rows[0].deliveryError).toBe("ALERT_WEBHOOK_URL not configured");
  expect(fetchMock).not.toHaveBeenCalled();
});


test("the Convex alert tag skips blank values", () => {
  const previous = {
    url: process.env.NEXT_PUBLIC_URL,
    app: process.env.APP_URL,
    site: process.env.CONVEX_SITE_URL,
  };
  process.env.NEXT_PUBLIC_URL = "";
  process.env.APP_URL = "https://prod.example.com";
  delete process.env.CONVEX_SITE_URL;
  try {
    expect(convexDeploymentTag()).toEqual({
      environment: "convex",
      host: "prod.example.com",
    });
  } finally {
    if (previous.url === undefined) delete process.env.NEXT_PUBLIC_URL;
    else process.env.NEXT_PUBLIC_URL = previous.url;
    if (previous.app === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = previous.app;
    if (previous.site === undefined) delete process.env.CONVEX_SITE_URL;
    else process.env.CONVEX_SITE_URL = previous.site;
  }
});
