import { beforeEach, describe, expect, it, vi } from "vitest";

const convexServerCall = vi.fn();
const sendEmail = vi.fn(async () => ({ ok: true }));
const getClerkUser = vi.fn();

vi.mock("@/lib/convex-server-call", () => ({ convexServerCall }));
vi.mock("@/lib/email", () => ({ sendEmail }));
vi.mock("@/lib/observability", () => ({
  reportError: vi.fn(async () => undefined),
  reportInfo: vi.fn(async () => undefined),
}));

describe("sendRefundNotification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/orders/get-by-id-internal") {
        return { userId: "user_buyer" };
      }
      if (path === "/instructors/get-name-by-id") {
        return "Peter Mohrbacher";
      }
      return null;
    });
    sendEmail.mockResolvedValue({ ok: true });
    getClerkUser.mockResolvedValue({
      id: "user_buyer",
      primaryEmailAddressId: "email_primary",
      emailAddresses: [
        { id: "email_secondary", emailAddress: "secondary@example.com" },
        { id: "email_primary", emailAddress: "Buyer@Example.com" },
      ],
      firstName: "Dustin",
      lastName: "Elle",
    });
    (globalThis as any).__TEST_CLERK_CLIENT__ = {
      users: { getUser: getClerkUser },
    };
  });

  it("emails the order owner from Clerk when no Convex users row exists", async () => {
    const { sendRefundNotification } = await import(
      "../../../apps/platform/lib/emails/refund-notification"
    );

    const result = await sendRefundNotification({
      source: "admin/refunds",
      provider: "paypal",
      payment: {
        _id: "payment_1",
        orderId: "order_1",
        currency: "usd",
        refundedAmount: "5.00",
      },
      sessionPack: { instructorId: "instructor_1" },
      refundAmount: "5.00",
      customReason: "Requested by customer",
      providerReference: "refund_123",
      idempotencyKey: "refund-email:payment_1:refund_123",
    });

    expect(result.sent).toBe(true);
    // No Convex users lookup is involved: the recipient comes from the owner's
    // Clerk profile, which is why a missing `users` row no longer drops the
    // receipt.
    expect(convexServerCall).not.toHaveBeenCalledWith(
      "/users/get-by-user-id",
      expect.anything()
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "buyer@example.com",
        idempotencyKey: expect.stringContaining(
          "refund-email:payment_1:refund_123"
        ),
        headers: expect.objectContaining({ "X-Email-Type": "refund" }),
      })
    );
  });

  it("uses an email placeholder owner without calling Clerk", async () => {
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/orders/get-by-id-internal") {
        return { userId: "email:guest@example.com" };
      }
      return "your instructor";
    });

    const { sendRefundNotification } = await import(
      "../../../apps/platform/lib/emails/refund-notification"
    );
    const result = await sendRefundNotification({
      source: "inngest:process-paypal-refund",
      provider: "paypal",
      payment: {
        _id: "payment_2",
        orderId: "order_2",
        currency: "usd",
        refundedAmount: "1.00",
      },
      sessionPack: null,
      refundAmount: "1.00",
      customReason: "Refunded by PayPal",
      providerReference: "refund_456",
    });

    expect(result.sent).toBe(true);
    expect(getClerkUser).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: "guest@example.com" })
    );
  });

  it("never throws when the order cannot be read", async () => {
    convexServerCall.mockRejectedValue(new Error("convex down"));

    const { sendRefundNotification } = await import(
      "../../../apps/platform/lib/emails/refund-notification"
    );
    await expect(
      sendRefundNotification({
        source: "admin/refunds",
        provider: "stripe",
        payment: {
          _id: "payment_3",
          orderId: "order_3",
          currency: "usd",
          refundedAmount: "5.00",
        },
        sessionPack: null,
        refundAmount: "5.00",
        customReason: "Refunded by Stripe",
        providerReference: "re_123",
      })
    ).resolves.toEqual({ sent: false });
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
