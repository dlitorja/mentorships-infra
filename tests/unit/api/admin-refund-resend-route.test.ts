import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "../api-route-utils";

const getPaymentById = "payments:getPaymentById";
const query = vi.fn();
const getAuthenticatedConvexClient = vi.fn(async () => ({ query }));
const convexServerCall = vi.fn(async () => ({ _id: "pack_1", status: "refunded" }));
const sendRefundNotification = vi.fn(async () => ({ sent: true }));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(async () => "user_admin"),
}));
vi.mock("@/lib/convex", () => ({ getAuthenticatedConvexClient }));
vi.mock("@/convex/_generated/api", () => ({
  api: { payments: { getPaymentById } },
}));
vi.mock("@/lib/convex-server-call", () => ({ convexServerCall }));
vi.mock("@/lib/emails/refund-notification", () => ({
  sendRefundNotification,
}));

function payment(overrides: Record<string, unknown> = {}) {
  return {
    _id: "payment_1",
    orderId: "order_1",
    provider: "paypal",
    providerPaymentId: "82981458LE832833Y",
    amount: "5.00",
    currency: "usd",
    status: "refunded",
    refundedAmount: "5.00",
    providerRefundIds: ["3YC92431KK770832H"],
    ...overrides,
  };
}

async function callRoute(body: object) {
  const { POST } = await import(
    "../../../apps/platform/app/api/admin/orders/[id]/refunds/resend/route"
  );
  return POST(
    makeRequest({
      method: "POST",
      url: "http://localhost/api/admin/orders/order_1/refunds/resend",
      body,
    }),
    { params: Promise.resolve({ id: "order_1" }) }
  );
}

describe("POST /api/admin/orders/[id]/refunds/resend", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockReset();
    convexServerCall.mockResolvedValue({ _id: "pack_1", status: "refunded" });
    sendRefundNotification.mockResolvedValue({ sent: true });
  });

  it("re-sends the full provider receipt with a fresh idempotency key", async () => {
    query.mockResolvedValue(payment());

    const response = await callRoute({ paymentId: "payment_1" });

    expect(response.status).toBe(200);
    expect(sendRefundNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "paypal",
        refundAmount: "5.00",
        refundType: "full",
        originalAmount: "5.00",
        refundedTotal: "5.00",
        remainingRefundable: "0.00",
        packClosed: true,
        providerReference: "3YC92431KK770832H",
        idempotencyKey: expect.stringMatching(
          /^refund-receipt-resend:payment_1:/
        ),
      })
    );
  });

  it("does not call an expired pack kept-open", async () => {
    query.mockResolvedValue(payment());
    convexServerCall.mockResolvedValue({
      _id: "pack_1",
      status: "expired",
      refundClosedAt: 1_700_000_000_000,
    });

    await callRoute({ paymentId: "payment_1" });

    expect(sendRefundNotification).toHaveBeenCalledWith(
      expect.objectContaining({ packClosed: null })
    );
  });

  it("recognises a close-out-kept-open active pack", async () => {
    query.mockResolvedValue(payment());
    convexServerCall.mockResolvedValue({
      _id: "pack_1",
      status: "active",
      refundClosedAt: 1_700_000_000_000,
    });

    await callRoute({ paymentId: "payment_1" });

    expect(sendRefundNotification).toHaveBeenCalledWith(
      expect.objectContaining({ packClosed: false })
    );
  });

  it("refuses a payment with no recorded refund", async () => {
    query.mockResolvedValue(
      payment({ status: "completed", refundedAmount: undefined, providerRefundIds: [] })
    );

    const response = await callRoute({ paymentId: "payment_1" });

    expect(response.status).toBe(409);
    expect(sendRefundNotification).not.toHaveBeenCalled();
  });

  it("refuses a payment from another order", async () => {
    query.mockResolvedValue(payment({ orderId: "order_other" }));

    const response = await callRoute({ paymentId: "payment_1" });

    expect(response.status).toBe(409);
    expect(sendRefundNotification).not.toHaveBeenCalled();
  });

  it("surfaces a send failure", async () => {
    query.mockResolvedValue(payment());
    sendRefundNotification.mockResolvedValue({ sent: false, skipped: "no_email" });

    const response = await callRoute({ paymentId: "payment_1" });
    const body = await response.json();

    expect(response.status).toBe(502);
    expect(body.error).toMatch(/no email/i);
  });
});
