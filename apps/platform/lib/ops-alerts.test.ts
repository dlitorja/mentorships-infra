import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCall } = vi.hoisted(() => ({ convexServerCall: vi.fn() }));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  ConvexServerCallError: class ConvexServerCallError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "ConvexServerCallError";
      this.status = status;
    }
  },
}));

import {
  buildDiscordPayload,
  deploymentTag,
  sanitizeAlertContext,
  sendOpsAlert,
} from "./ops-alerts";

const originalFetch = global.fetch;
const originalWebhook = process.env.ALERT_WEBHOOK_URL;

function mockFetch(ok = true, status = 204) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok,
    status,
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe("sendOpsAlert", () => {
  beforeEach(() => {
    convexServerCall.mockReset();
    process.env.ALERT_WEBHOOK_URL = "https://discord.example/webhook";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalWebhook === undefined) {
      delete process.env.ALERT_WEBHOOK_URL;
    } else {
      process.env.ALERT_WEBHOOK_URL = originalWebhook;
    }
  });

  it("records, delivers once, and marks the row delivered", async () => {
    convexServerCall
      .mockResolvedValueOnce({ recorded: true, deduped: false, alertId: "a1" })
      .mockResolvedValueOnce({ updated: true });
    const fetchMock = mockFetch();

    const result = await sendOpsAlert({
      severity: "critical",
      event: "fulfilment.failed",
      message: "Order paid but no pack",
      entityId: "orders_1",
      context: { code: "PRODUCT_MISSING" },
    });

    expect(result).toEqual({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(convexServerCall).toHaveBeenNthCalledWith(
      1,
      "/ops-alerts/record",
      expect.objectContaining({
        event: "fulfilment.failed",
        dedupeKey: "fulfilment.failed:orders_1",
      })
    );
    expect(convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/ops-alerts/mark-delivered",
      { id: "a1", delivered: true, error: undefined }
    );
  });

  it("tags every alert with the deployment environment and host", async () => {
    const previousEnv = process.env.VERCEL_ENV;
    const previousUrl = process.env.NEXT_PUBLIC_URL;
    const previousTarget = process.env.VERCEL_TARGET_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    process.env.VERCEL_ENV = "preview";
    process.env.NEXT_PUBLIC_URL = "https://staging.example.com";
    convexServerCall
      .mockResolvedValueOnce({ recorded: true, deduped: false, alertId: "a1" })
      .mockResolvedValueOnce({ updated: true });
    const fetchMock = mockFetch();

    try {
      await sendOpsAlert({
        severity: "warning",
        event: "test.environment",
        message: "which deploy?",
      });
    } finally {
      if (previousEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previousEnv;
      if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_URL;
      else process.env.NEXT_PUBLIC_URL = previousUrl;
      if (previousTarget === undefined) delete process.env.VERCEL_TARGET_ENV;
      else process.env.VERCEL_TARGET_ENV = previousTarget;
    }

    const record = convexServerCall.mock.calls[0][1] as { context: string };
    expect(JSON.parse(record.context)).toMatchObject({
      environment: "preview",
      host: "staging.example.com",
    });
    const body = (fetchMock.mock.calls[0][1] as RequestInit).body as string;
    expect(body).toContain("staging.example.com");
  });

  it("does not deliver a deduped alert", async () => {
    convexServerCall.mockResolvedValueOnce({
      recorded: false,
      deduped: true,
    });
    const fetchMock = mockFetch();

    const result = await sendOpsAlert({
      severity: "warning",
      event: "ratelimit.fail_open",
      message: "redis down",
    });

    expect(result).toEqual({ sent: false, deduped: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats an in-flight delivery as retryable, not deduped", async () => {
    convexServerCall.mockResolvedValueOnce({
      recorded: false,
      deduped: true,
      inFlight: true,
    });
    const fetchMock = mockFetch();

    const result = await sendOpsAlert({
      severity: "warning",
      event: "stripe.invoice.payment_failed",
      message: "failed payment",
    });

    expect(result).toEqual({ sent: false, reason: "in_flight" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("still delivers when the dedupe store is unreachable", async () => {
    convexServerCall.mockRejectedValueOnce(new Error("convex down"));
    const fetchMock = mockFetch();

    const result = await sendOpsAlert({
      severity: "critical",
      event: "webhook.signature_invalid",
      message: "bad signature",
    });

    expect(result).toEqual({ sent: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("never stores the webhook URL in a delivery error", async () => {
    convexServerCall
      .mockResolvedValueOnce({ recorded: true, deduped: false, alertId: "a1" })
      .mockResolvedValueOnce({ updated: true });
    global.fetch = vi
      .fn()
      .mockRejectedValue(
        new TypeError(
          "Failed to parse URL from https://discord.com/api/webhooks/secret-token"
        )
      ) as unknown as typeof fetch;

    const result = await sendOpsAlert({
      severity: "critical",
      event: "fulfilment.failed",
      message: "no pack",
    });

    expect(result).toEqual({ sent: false, reason: "network_error" });
    expect(JSON.stringify(convexServerCall.mock.calls[1])).not.toContain(
      "secret-token"
    );
    expect(JSON.stringify(convexServerCall.mock.calls[1])).not.toContain(
      "discord.com"
    );
  });

  it("reports a missing webhook instead of throwing", async () => {
    delete process.env.ALERT_WEBHOOK_URL;
    convexServerCall.mockResolvedValueOnce({
      recorded: true,
      deduped: false,
      alertId: "a1",
    });
    convexServerCall.mockResolvedValueOnce({ updated: true });

    const result = await sendOpsAlert({
      severity: "warning",
      event: "email.failed",
      message: "resend error",
    });

    expect(result).toEqual({ sent: false, reason: "not_configured" });
    expect(convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/ops-alerts/mark-delivered",
      {
        id: "a1",
        delivered: false,
        error: "ALERT_WEBHOOK_URL not configured",
      }
    );
  });
});

describe("alert payload", () => {
  it("redacts sensitive context keys and never pings", () => {
    const context = sanitizeAlertContext({
      authorization: "Bearer nope",
      apiKey: "sk_live_nope",
      nested: { token: "secret", code: "OK" },
      orderId: "orders_1",
    });

    expect(context).not.toContain("nope");
    expect(context).not.toContain("sk_live");
    expect(context).toContain("orders_1");

    const payload = buildDiscordPayload({
      severity: "critical",
      event: "capture.failed",
      message: "PayPal capture failed",
      entityId: "PAYPAL-1",
      context: { code: "INSTRUMENT_DECLINED" },
    });

    expect(payload.content).toContain("CRITICAL");
    expect(payload.content).toContain("capture.failed");
    expect(payload.content).toContain("PAYPAL-1");
    expect(payload.content).toContain("INSTRUMENT_DECLINED");
    expect(payload.allowed_mentions.parse).toEqual([]);
  });

  it("truncates an oversized body below Discord's limit", () => {
    const payload = buildDiscordPayload({
      severity: "info",
      event: "test",
      message: "x".repeat(5000),
    });
    expect(payload.content.length).toBeLessThanOrEqual(1900);
  });
});


describe("alert redaction and tagging", () => {
  it("scrubs email addresses out of provider error text", () => {
    const context = sanitizeAlertContext({
      error: "Resend rejected buyer@example.com: mailbox unavailable",
    });
    expect(context).toContain("[email]");
    expect(context).not.toContain("buyer@");
  });

  it("skips a blank preferred URL when tagging the host", () => {
    const previous = {
      url: process.env.NEXT_PUBLIC_URL,
      app: process.env.APP_URL,
      vercel: process.env.VERCEL_URL,
      env: process.env.VERCEL_ENV,
      target: process.env.VERCEL_TARGET_ENV,
    };
    process.env.NEXT_PUBLIC_URL = "";
    process.env.APP_URL = "https://prod.example.com";
    delete process.env.VERCEL_URL;
    delete process.env.VERCEL_TARGET_ENV;
    process.env.VERCEL_ENV = "production";
    try {
      expect(deploymentTag()).toMatchObject({
        environment: "production",
        host: "prod.example.com",
      });
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        const name =
          key === "url"
            ? "NEXT_PUBLIC_URL"
            : key === "app"
              ? "APP_URL"
              : key === "vercel"
                ? "VERCEL_URL"
                : key === "env"
                  ? "VERCEL_ENV"
                  : "VERCEL_TARGET_ENV";
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});


describe("deploymentTag custom environments", () => {
  it("prefers the custom environment name, canonical host and branch", () => {
    const keys = [
      "VERCEL_TARGET_ENV",
      "VERCEL_ENV",
      "NEXT_PUBLIC_URL",
      "APP_URL",
      "VERCEL_URL",
      "VERCEL_GIT_COMMIT_REF",
    ] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env.VERCEL_TARGET_ENV = "staging";
    process.env.VERCEL_ENV = "preview";
    process.env.NEXT_PUBLIC_URL = "https://staging.mentorships.huckleberry.art";
    delete process.env.APP_URL;
    process.env.VERCEL_URL = "mentorships-infra-platform-abc.vercel.app";
    process.env.VERCEL_GIT_COMMIT_REF = "staging";

    try {
      expect(deploymentTag()).toEqual({
        environment: "staging",
        host: "staging.mentorships.huckleberry.art",
        deploymentHost: "mentorships-infra-platform-abc.vercel.app",
        branch: "staging",
      });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key]!;
      }
    }
  });
});

describe("omit-default buyer PII alert redaction", () => {
  it("drops studentEmail/memberEmail/purchaseId keys at any depth and scrubs messages", () => {
    const purchaseId =
      "kajabi:purchase.created:off_test:tx_test:buyer@example.com";
    const context = sanitizeAlertContext({
      studentEmail: "buyer@example.com",
      buyerEmail: "buyer@example.com",
      memberEmail: "buyer@example.com",
      email: "buyer@example.com",
      purchaseId,
      orderId: "orders_1",
      nested: {
        email: "buyer@example.com",
        items: [{ purchaseId, safe: "kept" }],
      },
    });
    expect(context).not.toBeNull();
    expect(context).not.toContain("buyer@example.com");
    expect(context).not.toContain("kajabi:purchase.created");
    expect(context).not.toContain("purchaseId");
    expect(context).not.toContain("studentEmail");
    expect(context).toContain("orders_1");
    expect(context).toContain("kept");

    const payload = buildDiscordPayload({
      severity: "warning",
      event: "test.pii",
      message: "failed for buyer@example.com",
      context: { purchaseId, orderId: "orders_1" },
    });
    expect(payload.content).not.toContain("buyer@example.com");
    expect(payload.content).not.toContain("kajabi:purchase.created");
    expect(payload.content).toContain("[email]");
    expect(payload.content).toContain("orders_1");
  });
});
