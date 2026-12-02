import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeRequest } from "../api-route-utils";

const getPaymentById = "payments:getPaymentById";
const adminProcessRefund = "payments:adminProcessRefund";
const getOrderById = "orders:getOrderById";
const getUserByUserId = "users:getUserByUserId";
const getStudentsForAdmin = "admin:getStudentsForAdmin";

const query = vi.fn();
const mutation = vi.fn();
const getAuthenticatedConvexClient = vi.fn(async () => ({ query, mutation }));
const createPayPalRefund = vi.fn(async () => ({ id: "refund_123" }));
const convexServerCall = vi.fn(async (path: string) =>
  path === "/session-packs/get-by-payment-id"
    ? { _id: "pack_1" }
    : { closed: true }
);
const sendRefundNotification = vi.fn(async () => ({ sent: true }));

vi.mock("@/lib/auth-helpers", () => ({
  requireRoleForApi: vi.fn(async () => "user_admin"),
}));

vi.mock("@/lib/convex", () => ({
  getAuthenticatedConvexClient,
}));

vi.mock("@/convex/_generated/api", () => ({
  api: {
    payments: {
      getPaymentById,
      adminProcessRefund,
    },
    orders: { getOrderById },
    users: { getUserByUserId },
    admin: { getStudentsForAdmin },
  },
}));

vi.mock("@mentorships/payments", () => ({
  createPayPalRefund,
}));

vi.mock("@/lib/stripe", () => ({
  stripe: { refunds: { create: vi.fn() } },
}));

vi.mock("@/lib/emails/refund-notification", () => ({
  sendRefundNotification,
}));

vi.mock("@/lib/convex-server-call", () => ({ convexServerCall }));

describe("POST /api/admin/refunds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockReset();
    mutation.mockReset();
    convexServerCall.mockImplementation(async (path: string) =>
      path === "/session-packs/get-by-payment-id"
        ? { _id: "pack_1" }
        : { closed: true }
    );
  });

  it("reads the payment with the admin's authenticated Convex client", async () => {
    // `getPaymentById` returns null without a Convex identity, which surfaced
    // as "Payment not found" for a payment the Details view could display.
    query.mockImplementation(async (fn: string) => {
      if (fn === getPaymentById) {
        return {
          _id: "payment_1",
          orderId: "order_1",
          provider: "paypal",
          providerPaymentId: "82981458LE832833Y",
          amount: "5.00",
          currency: "usd",
          status: "completed",
          refundedAmount: undefined,
        };
      }
      if (fn === getOrderById) return { userId: "user_buyer" };
      if (fn === getUserByUserId) {
        return { email: "buyer@example.com", firstName: "Dustin", lastName: "Elle" };
      }
      if (fn === getStudentsForAdmin) {
        return { items: [{ sessionPacks: [{ instructorName: "Peter Mohrbacher" }] }] };
      }
      return null;
    });
    mutation.mockResolvedValue({ status: "refunded", refundedAmount: "5.00" });

    const { POST } = await import("../../../apps/platform/app/api/admin/refunds/route");
    const response = await POST(
      makeRequest({
        method: "POST",
        url: "http://localhost/api/admin/refunds",
        body: {
          paymentId: "payment_1",
          refundType: "full",
          reason: "Requested by customer",
        },
      })
    );

    expect(getAuthenticatedConvexClient).toHaveBeenCalled();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.refund.providerRefundId).toBe("refund_123");
    expect(body.refund.bookingClosedOut).toBe(true);
    expect(createPayPalRefund).toHaveBeenCalledWith(
      "82981458LE832833Y",
      "5.00",
      "USD",
      undefined,
      // PayPal-Request-Id: the same deterministic key the Stripe branch uses,
      // so a double-submit returns the SAME refund instead of moving money
      // twice. `priorRefunded` is 0 because this is the first refund.
      { paypalRequestId: "refund:payment_1:full:5.00:0.00" }
    );
    // The provider refund id is recorded on the payment so PayPal's webhook
    // echo of this same refund is not counted a second time.
    expect(mutation).toHaveBeenCalledWith(adminProcessRefund, {
      paymentId: "payment_1",
      refundAmount: "5.00",
      providerRefundId: "refund_123",
    });
    // The close-out (pack, seat, workspace) runs for a full refund.
    expect(convexServerCall).toHaveBeenCalledWith("/session-packs/refund-closeout", {
      sessionPackId: "pack_1",
    });
    // The receipt goes through the owner-resolving helper, not the (possibly
    // missing) Convex `users` row.
    expect(sendRefundNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "admin/refunds",
        provider: "paypal",
        refundAmount: "5.00",
        providerReference: "refund_123",
        sessionPack: { _id: "pack_1" },
      })
    );
  });

  it("a partial amount that completes the balance is described as a full refund", async () => {
    query.mockImplementation(async (fn: string) => {
      if (fn === getPaymentById) {
        return {
          _id: "payment_1",
          orderId: "order_1",
          provider: "paypal",
          providerPaymentId: "capture_1",
          amount: "5.00",
          currency: "usd",
          status: "completed",
          refundedAmount: "4.00",
        };
      }
      if (fn === getOrderById) return { userId: "user_buyer" };
      if (fn === getUserByUserId) return { email: "buyer@example.com" };
      return null;
    });
    mutation.mockResolvedValue({ status: "refunded", refundedAmount: "5.00" });
    convexServerCall.mockResolvedValue({ closed: true, seatReleased: true });

    const { POST } = await import("../../../apps/platform/app/api/admin/refunds/route");
    const response = await POST(
      makeRequest({
        method: "POST",
        url: "http://localhost/api/admin/refunds",
        body: {
          paymentId: "payment_1",
          refundType: "partial",
          amount: "1.00",
          reason: "Requested by customer",
        },
      })
    );

    expect(response.status).toBe(200);
    expect(sendRefundNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        refundType: "full",
        packClosed: true,
        workspaceEnded: true,
      })
    );
  });

  it("a partial refund leaves the pack/seat close-out untouched", async () => {
    query.mockImplementation(async (fn: string) => {
      if (fn === getPaymentById) {
        return {
          _id: "payment_1",
          orderId: "order_1",
          provider: "paypal",
          providerPaymentId: "82981458LE832833Y",
          amount: "5.00",
          currency: "usd",
          status: "completed",
          refundedAmount: "1.00",
        };
      }
      if (fn === getOrderById) return { userId: "user_buyer" };
      if (fn === getUserByUserId) return { email: "buyer@example.com" };
      return null;
    });
    mutation.mockResolvedValue({ status: "completed", refundedAmount: "2.00" });

    const { POST } = await import("../../../apps/platform/app/api/admin/refunds/route");
    const response = await POST(
      makeRequest({
        method: "POST",
        url: "http://localhost/api/admin/refunds",
        body: {
          paymentId: "payment_1",
          refundType: "partial",
          amount: "1.00",
          reason: "Requested by customer",
        },
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.refund.bookingClosedOut).toBe(false);
    expect(convexServerCall).not.toHaveBeenCalledWith(
      "/session-packs/refund-closeout",
      expect.anything()
    );
  });
});
