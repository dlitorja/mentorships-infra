import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "tests/unit/api-route-utils";

const mockVerify = vi.fn();
const mockGetWebhookId = vi.fn();
const mockParse = vi.fn();
const mockGetOrder = vi.fn();
const mockSend = vi.fn();
const mockConvexServerCall = vi.fn();
const mockReportError = vi.fn();
const mockReportInfo = vi.fn();

vi.mock("@mentorships/payments", () => ({
  verifyPayPalWebhookSignature: mockVerify,
  getPayPalWebhookId: mockGetWebhookId,
  parsePayPalWebhookEvent: mockParse,
  getPayPalOrder: mockGetOrder,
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

const envelope = {
  id: "WH-EVT-1",
  event_type: "PAYMENT.CAPTURE.COMPLETED",
  resource_type: "capture",
  summary: "Payment completed",
  resource: { id: "cap_1" },
};

function postRequest(headers: Record<string, string>, body: object = envelope) {
  return makeRequest({
    method: "POST",
    url: "https://platform.test/api/webhooks/paypal",
    body,
    headers,
  });
}

describe("POST /api/webhooks/paypal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("TEST_WEBHOOK_BYPASS", "true");
    vi.stubEnv("TEST_WEBHOOK_BYPASS_KEY", "bypass-secret");
    mockGetWebhookId.mockReturnValue("wh_live_1");
    mockVerify.mockResolvedValue(false);
    mockParse.mockReturnValue(null);
    mockSend.mockResolvedValue(undefined);
    mockConvexServerCall.mockResolvedValue({});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("rejects a forged bypass that does not present the shared key", async () => {
    const response = await POST(
      postRequest({ "x-test-bypass": "1" })
    );

    expect(response.status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
    // It fell through to real signature verification, which rejected it.
    expect(mockVerify).toHaveBeenCalled();
  });

  it("refuses the bypass entirely on production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");

    const response = await POST(
      postRequest({
        "x-test-bypass": "1",
        "x-test-bypass-key": "bypass-secret",
      })
    );

    expect(response.status).toBe(400);
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockVerify).toHaveBeenCalled();
  });

  it("accepts the bypass with the shared key and dispatches with an Inngest id", async () => {
    const response = await POST(
      postRequest(
        {
          "x-test-bypass": "1",
          "x-test-bypass-key": "bypass-secret",
        },
        {
          event_type: "PAYMENT.CAPTURE.COMPLETED",
          data: { captureId: "cap_1", orderId: "orders_1", packId: "products_1" },
        }
      )
    );

    expect(response.status).toBe(200);
    expect(mockVerify).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledWith({
      id: "paypal-capture-completed-cap_1",
      name: "paypal/payment.capture.completed",
      data: { captureId: "cap_1", orderId: "orders_1", packId: "products_1" },
    });
  });

  it("acknowledges a duplicate signed delivery without dispatching", async () => {
    mockVerify.mockResolvedValue(true);
    mockParse.mockReturnValue({
      id: "WH-EVT-1",
      eventType: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: "cap_1" },
    });
    mockConvexServerCall.mockImplementation(async (path: string) =>
      path === "/webhook-events/record"
        ? { duplicate: true, id: "log_1", status: "processed" }
        : {}
    );

    const response = await POST(postRequest({}));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ received: true, duplicate: true });
    expect(mockSend).not.toHaveBeenCalled();
  });
});
