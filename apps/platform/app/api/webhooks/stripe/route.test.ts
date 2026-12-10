import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";

const mockConstructEvent = vi.fn();
const mockSend = vi.fn();
const mockConvexServerCall = vi.fn();
const mockReportError = vi.fn();
const mockReportInfo = vi.fn();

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
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    delete process.env.STRIPE_WEBHOOK_SECRET_KAJABI;
    mockSend.mockResolvedValue(undefined);
    mockConvexServerCall.mockResolvedValue({});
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
});
