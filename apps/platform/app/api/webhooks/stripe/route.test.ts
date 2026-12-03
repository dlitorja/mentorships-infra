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
