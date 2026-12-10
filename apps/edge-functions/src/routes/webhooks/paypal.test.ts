import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../lib/env";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  getOrder: vi.fn(),
  send: vi.fn(),
}));

vi.mock("../../lib/paypal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/paypal")>();
  return {
    ...actual,
    verifyPayPalWebhookSignature: mocks.verify,
    getPayPalOrder: mocks.getOrder,
  };
});

vi.mock("../../lib/inngest", () => ({
  createInngestClient: () => ({ send: mocks.send }),
}));

import { handlePayPalWebhook } from "./paypal";

const liveDeploymentEnv = {
  PAYPAL_MODE: "live",
  PAYPAL_CLIENT_ID: "live-client-id",
  PAYPAL_CLIENT_SECRET: "live-client-secret",
  PAYPAL_WEBHOOK_ID: "live-legacy-webhook",
  PAYPAL_WEBHOOK_ID_LIVE: "live-webhook",
  PAYPAL_WEBHOOK_ID_SANDBOX: "sandbox-webhook",
  PAYPAL_CLIENT_ID_SANDBOX: "sandbox-client-id",
  PAYPAL_CLIENT_SECRET_SANDBOX: "sandbox-client-secret",
} as Env;

const captureEvent = {
  id: "WH-CAPTURE-1",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource_type: "capture",
  summary: "Payment completed",
  resource: {
    id: "CAPTURE-1",
    status: "COMPLETED",
    amount: { value: "10.00", currency_code: "USD" },
    links: [
      {
        rel: "up",
        href: "https://api.paypal.com/v2/checkout/orders/PAYPAL-ORDER-1",
      },
    ],
  },
};

function webhookRequest(path = "/webhooks/paypal") {
  return new Request(`https://worker.test${path}`, {
    method: "POST",
    body: JSON.stringify(captureEvent),
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  mocks.verify.mockReset();
  mocks.getOrder.mockReset();
  mocks.send.mockReset();
  mocks.verify.mockResolvedValue(true);
});

describe("handlePayPalWebhook sandbox route", () => {
  it("verifies with the sandbox webhook id and never forwards to Inngest", async () => {
    const response = await handlePayPalWebhook(webhookRequest(), liveDeploymentEnv, {
      mode: "sandbox",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      received: true,
      eventId: captureEvent.id,
      mode: "sandbox",
    });
    expect(mocks.verify).toHaveBeenCalledWith(
      JSON.stringify(captureEvent),
      expect.any(Object),
      "sandbox-webhook"
    );
    expect(mocks.getOrder).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("rejects an invalid signature without acknowledging", async () => {
    mocks.verify.mockResolvedValue(false);

    const response = await handlePayPalWebhook(
      webhookRequest("/webhooks/paypal/sandbox"),
      liveDeploymentEnv,
      { mode: "sandbox" }
    );

    expect(response.status).toBe(400);
    expect(mocks.getOrder).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("returns 400 when signature verification throws on missing headers", async () => {
    mocks.verify.mockRejectedValue(
      new Error("Missing required PayPal webhook headers")
    );

    const response = await handlePayPalWebhook(
      webhookRequest("/webhooks/paypal/sandbox"),
      liveDeploymentEnv,
      { mode: "sandbox" }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Invalid signature" });
    expect(mocks.getOrder).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not fall back to live credentials on a live deployment", async () => {
    const liveOnlyEnv = {
      ...liveDeploymentEnv,
      PAYPAL_CLIENT_ID_SANDBOX: undefined,
      PAYPAL_CLIENT_SECRET_SANDBOX: undefined,
      PAYPAL_WEBHOOK_ID_SANDBOX: undefined,
    } as Env;

    const response = await handlePayPalWebhook(
      webhookRequest("/webhooks/paypal/sandbox"),
      liveOnlyEnv,
      { mode: "sandbox" }
    );

    expect(response.status).toBe(500);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("fails closed when the sandbox credentials are missing", async () => {
    const noSandboxCredentials = {
      ...liveDeploymentEnv,
      PAYPAL_CLIENT_ID_SANDBOX: undefined,
      PAYPAL_CLIENT_SECRET_SANDBOX: undefined,
    } as Env;

    const response = await handlePayPalWebhook(
      webhookRequest("/webhooks/paypal/sandbox"),
      noSandboxCredentials,
      { mode: "sandbox" }
    );

    expect(response.status).toBe(500);
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("handlePayPalWebhook live route", () => {
  it("keeps using the live webhook id and forwards captures to Inngest", async () => {
    mocks.getOrder.mockResolvedValue({
      purchase_units: [
        {
          custom_id: JSON.stringify({
            orderId: "convex-order-1",
            packId: "pack-1",
          }),
        },
      ],
      payer: { email_address: "student@example.com" },
    });

    const response = await handlePayPalWebhook(webhookRequest(), liveDeploymentEnv);

    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledWith(
      JSON.stringify(captureEvent),
      expect.any(Object),
      "live-webhook"
    );
    expect(mocks.getOrder).toHaveBeenCalledWith(
      "PAYPAL-ORDER-1",
      liveDeploymentEnv,
      "live"
    );
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "paypal/payment.capture.completed",
        data: expect.objectContaining({
          captureId: "CAPTURE-1",
          orderId: "convex-order-1",
          packId: "pack-1",
        }),
      })
    );
  });
});
