import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";

const mockConstructEvent = vi.fn();
const mockSend = vi.fn();
const mockConvexServerCall = vi.fn();
const mockReportError = vi.fn();
const mockReportInfo = vi.fn();
const mockSendOpsAlert = vi.fn();

vi.mock("@/lib/stripe", () => ({
  stripe: { webhooks: { constructEvent: mockConstructEvent } },
}));

vi.mock("@/inngest/client", () => ({
  inngest: { send: mockSend },
}));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall: mockConvexServerCall,
}));

vi.mock("@/lib/observability", () => ({
  reportError: mockReportError,
  reportInfo: mockReportInfo,
}));

vi.mock("@/lib/ops-alerts", () => ({
  sendOpsAlert: mockSendOpsAlert,
}));

const originalNodeEnv = process.env.NODE_ENV;
const originalStripeSecretKey = process.env.STRIPE_SECRET_KEY;

const { POST } = await import("./route");

const checkoutEvent = {
  id: "evt_checkout_1",
  type: "checkout.session.completed",
  livemode: true,
  data: {
    object: {
      id: "cs_test_1",
      metadata: { order_id: "orders_1", user_id: "user_1", pack_id: "products_1" },
      customer_details: { email: "buyer@example.com" },
    },
  },
};

function postRequest() {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/webhooks/stripe",
    body: {},
    headers: { "stripe-signature": "sig_test" },
  });
}

describe("POST /api/webhooks/stripe", () => {
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalStripeSecretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalStripeSecretKey;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    delete process.env.STRIPE_WEBHOOK_SECRET_KAJABI;
    delete process.env.STRIPE_SECRET_KEY;
    mockSend.mockResolvedValue(undefined);
    mockSendOpsAlert.mockResolvedValue({ sent: true });
    mockConvexServerCall.mockResolvedValue({});
    delete process.env.VERCEL_ENV;
    delete process.env.STRIPE_WEBHOOK_ENDPOINT_ID;
    delete process.env.STRIPE_WEBHOOK_ENDPOINT_ID_KAJABI;
    mockConstructEvent.mockReturnValue(checkoutEvent);
  });

  it("acknowledges a duplicate delivery without dispatching", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: true, id: "log_1", status: "processed" }
        : {}
    );

    const response = await POST(postRequest());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ received: true, duplicate: true });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("dispatches once with a stable Inngest id and marks the event processed", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: false, id: "log_1", status: "received" }
        : {}
    );

    const response = await POST(postRequest());
    expect(response.status).toBe(200);

    expect(mockSend).toHaveBeenCalledWith({
      id: "stripe-checkout-cs_test_1",
      name: "stripe/checkout.session.completed",
      data: {
        sessionId: "cs_test_1",
        orderId: "orders_1",
        userId: "user_1",
        packId: "products_1",
        studentEmail: "buyer@example.com",
      },
    });
    expect(mockConvexServerCall).toHaveBeenCalledWith(
      "/webhook-events/mark",
      expect.objectContaining({ id: "log_1", status: "processed" })
    );
    expect(mockReportInfo).toHaveBeenCalledWith({
      source: "webhooks/stripe",
      message:
        "Sent checkout.session.completed event to Inngest for order orders_1",
      context: { orderId: "orders_1", sessionId: "cs_test_1" },
    });
    expect(JSON.stringify(mockReportInfo.mock.calls)).not.toContain(
      "buyer@example.com"
    );
  });

  it("keeps delivering when the event ledger is unavailable", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/webhook-events/record") throw new Error("convex down");
      return {};
    });

    const response = await POST(postRequest());

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Failed to record webhook event; continuing",
      })
    );
  });

  it("reports a ledger mark failure without returning 500 for a recorded event", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) => {
      if (path === "/webhook-events/record") {
        return { duplicate: false, id: "log_1", status: "received" };
      }
      if (path === "/webhook-events/mark") throw new Error("convex down");
      return {};
    });

    const response = await POST(postRequest());

    expect(response.status).toBe(200);
    expect(mockReportError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Failed to mark webhook event status; delivery already recorded",
      })
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("re-dispatches a delivery whose previous dispatch failed", async () => {
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: true, id: "log_1", status: "dispatch_failed" }
        : {}
    );

    const response = await POST(postRequest());

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("verifies a Kajabi delivery with the Kajabi signing secret", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_platform";
    process.env.STRIPE_WEBHOOK_SECRET_KAJABI = "whsec_kajabi";

    const invoiceEvent = {
      id: "evt_invoice_failed_1",
      type: "invoice.payment_failed",
      livemode: false,
      data: { object: { id: "in_failed_1" } },
    };
    mockConstructEvent.mockImplementation(
      (_body: string, _signature: string, secret: string) => {
        if (secret === "whsec_kajabi") return invoiceEvent;
        throw new Error("No signatures found matching the expected signature");
      }
    );
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: false, id: "log_1", status: "received" }
        : {}
    );

    const response = await POST(postRequest());

    expect(response.status).toBe(200);
    expect(mockSend).toHaveBeenCalledWith({
      id: "stripe-invoice-failed-in_failed_1",
      name: "stripe/invoice.payment_failed",
      data: { invoiceId: "in_failed_1", livemode: false },
    });
  });

  it("still accepts the platform secret for existing events", async () => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_platform";
    process.env.STRIPE_WEBHOOK_SECRET_KAJABI = "whsec_kajabi";
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: false, id: "log_1", status: "received" }
        : {}
    );

    const response = await POST(postRequest());

    expect(response.status).toBe(200);
    expect(mockConstructEvent).toHaveBeenCalledWith(
      expect.any(String),
      "sig_test",
      "whsec_platform"
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("labels the known staging smoke probe as expected", async () => {
    process.env.VERCEL_TARGET_ENV = "staging";
    mockConstructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/stripe",
        body: { type: "checkout.session.completed" },
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
      })
    );

    expect(response.status).toBe(400);
    expect(mockSendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "warning",
        event: "stripe.webhook.signature_invalid",
        message: expect.stringContaining("EXPECTED — staging smoke probe"),
        dedupeKey: "stripe.webhook.signature_invalid:expected-probe",
        context: expect.objectContaining({
          expectedProbe: true,
          eventType: "checkout.session.completed",
          signingCandidatesTried: ["STRIPE_WEBHOOK_SECRET"],
          probeSource: "tests/staging/staging-smoke.spec.ts",
        }),
      })
    );
  });

  it("keeps a real signature failure unlabelled and includes identifiers", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_unit";
    process.env.STRIPE_WEBHOOK_ENDPOINT_ID = "we_platform_test";
    mockConstructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/stripe",
        body: { id: "evt_real_failure", type: "invoice.payment_failed" },
        headers: { "stripe-signature": "t=1,v1=not-the-probe" },
      })
    );

    expect(response.status).toBe(400);
    const call = mockSendOpsAlert.mock.calls[0][0];
    expect(call.message).not.toContain("EXPECTED");
    expect(call.dedupeKey).toBe("stripe.webhook.signature_invalid");
    expect(call.context).toMatchObject({
      stripeMode: "test",
      expectedProbe: false,
      eventId: "evt_real_failure",
      eventType: "invoice.payment_failed",
      endpointId: "we_platform_test",
      signingCandidatesTried: ["STRIPE_WEBHOOK_SECRET"],
    });
  });

  it("reports live Stripe mode alongside the matching endpoint", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_unit";
    process.env.STRIPE_WEBHOOK_ENDPOINT_ID = "we_platform_live";
    mockConstructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/stripe",
        body: { id: "evt_live_failure", type: "invoice.payment_failed" },
        headers: { "stripe-signature": "t=1,v1=not-the-probe" },
      })
    );

    expect(response.status).toBe(400);
    const call = mockSendOpsAlert.mock.calls[0][0];
    expect(call.context).toMatchObject({
      stripeMode: "live",
      expectedProbe: false,
      endpointId: "we_platform_live",
    });
  });

  it("labels the probe on staging even though NODE_ENV is production", async () => {
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_TARGET_ENV = "staging";
    mockConstructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/stripe",
        body: { type: "checkout.session.completed" },
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
      })
    );

    expect(response.status).toBe(400);
    const call = mockSendOpsAlert.mock.calls[0][0];
    expect(call.message).toContain("EXPECTED — staging smoke probe");
    expect(call.context.expectedProbe).toBe(true);
  });

  it("never labels the probe marker as expected on a production deployment", async () => {
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "production";
    delete process.env.VERCEL_TARGET_ENV;
    mockConstructEvent.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature");
    });

    const response = await POST(
      makeRequest({
        method: "POST",
        url: "https://platform.test/api/webhooks/stripe",
        body: { type: "checkout.session.completed" },
        headers: { "stripe-signature": "t=1,v1=deadbeef" },
      })
    );

    expect(response.status).toBe(400);
    const call = mockSendOpsAlert.mock.calls[0][0];
    expect(call.message).not.toContain("EXPECTED");
    expect(call.context.expectedProbe).toBe(false);
  });
});
