import { beforeEach, describe, expect, it, vi } from "vitest";

const { convexServerCall } = vi.hoisted(() => ({ convexServerCall: vi.fn() }));
const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn() }));
const { sendOpsAlert } = vi.hoisted(() => ({ sendOpsAlert: vi.fn() }));
const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));

vi.mock("@/lib/clerk-magic-links", () => ({
  resolveClerkClient: vi.fn(),
}));
vi.mock("@/lib/email", () => ({ sendEmail }));
vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  ConvexServerCallError: class ConvexServerCallError extends Error {},
}));
vi.mock("@/lib/observability", () => ({ reportError }));
vi.mock("@/lib/ops-alerts", () => ({ sendOpsAlert }));

import { refundEmailAlertKey, sendRefundNotification } from "./refund-notification";

const input = {
  source: "inngest:process-paypal-refund",
  provider: "paypal" as const,
  payment: {
    _id: "payments_1",
    orderId: "orders_1",
    currency: "usd",
    refundedAmount: "10.00",
  },
  sessionPack: null,
  refundAmount: "10.00",
  customReason: "Requested by customer",
  providerReference: "REF-1",
  refundId: "REF-1",
};

describe("sendRefundNotification", () => {
  beforeEach(() => {
    convexServerCall.mockReset();
    sendEmail.mockReset();
    sendOpsAlert.mockReset();
    reportError.mockReset();
    convexServerCall.mockImplementation(async (path: string) => {
      if (path === "/orders/get-by-id-internal") {
        return { userId: "email:student@example.com" };
      }
      return null;
    });
    sendOpsAlert.mockResolvedValue({ sent: true });
  });

  it("raises exactly one ops alert when the receipt fails to send", async () => {
    sendEmail.mockResolvedValue({ ok: false, error: "smtp down" });

    const result = await sendRefundNotification(input);

    expect(result).toEqual({ sent: false });
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
    expect(sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "email.refund.failed",
        entityId: "payments_1",
        dedupeKey: "email.refund.failed:payments_1:REF-1",
      })
    );
  });

  it("versions the provider idempotency key with the template version", async () => {
    sendEmail.mockResolvedValue({ ok: true, id: "email_1" });

    await sendRefundNotification(input);

    const arg = sendEmail.mock.calls[0]![0] as { idempotencyKey: string };
    expect(arg.idempotencyKey).toContain(":v2026-12-07");
  });

  it("still alerts for a different idempotency-key rejection", async () => {
    sendEmail.mockResolvedValue({
      ok: false,
      error: "Invalid idempotency key",
    });

    const result = await sendRefundNotification(input);

    expect(result).toEqual({ sent: false });
    expect(sendOpsAlert).toHaveBeenCalledTimes(1);
  });

  it("treats a reused idempotency key as an already-delivered receipt", async () => {
    sendEmail.mockResolvedValue({
      ok: false,
      error:
        "This idempotency key has been used with this HTTP method and endpoint within the last 24 hours, but the request body was modified and doesn't match the original request.",
    });

    const result = await sendRefundNotification(input);

    expect(result).toEqual({ sent: true, deduped: true });
    expect(sendOpsAlert).not.toHaveBeenCalled();
    expect(convexServerCall).toHaveBeenCalledWith("/ops-alerts/resolve", {
      dedupeKey: "email.refund.failed:payments_1:REF-1",
    });
  });

  it("does not alert when the receipt is delivered", async () => {
    sendEmail.mockResolvedValue({ ok: true, id: "email_1" });

    const result = await sendRefundNotification(input);

    expect(result).toEqual({ sent: true });
    expect(sendOpsAlert).not.toHaveBeenCalled();
    expect(convexServerCall).toHaveBeenCalledWith("/ops-alerts/resolve", {
      dedupeKey: "email.refund.failed:payments_1:REF-1",
    });
  });
});

describe("refundEmailAlertKey", () => {
  it("uses the per-refund identity, not just the payment", () => {
    const first = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_1",
      idempotencyKey: "refund:re_1",
      providerReference: "re_1",
      refundAmount: "5.00",
    });
    const second = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_2",
      idempotencyKey: "refund:re_2",
      providerReference: "re_2",
      refundAmount: "5.00",
    });
    expect(first).not.toBe(second);
    expect(first).toContain("re_1");
    expect(second).toContain("re_2");
  });

  it("keeps the same key across a manual resend with a fresh idempotency key", () => {
    const original = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_1",
      idempotencyKey: "refund-email:payments_1:re_1",
      providerReference: "re_1",
      refundAmount: "5.00",
    });
    const resend = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_1",
      idempotencyKey: "refund-receipt-resend:payments_1:random-uuid",
      providerReference: "re_1",
      refundAmount: "10.00",
    });
    expect(resend).toBe(original);
  });
});

  it("distinguishes two refunds that share a charge reference", () => {
    const first = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_1",
      idempotencyKey: "refund-email:payments_1:re_1",
      providerReference: "ch_1",
      refundAmount: "5.00",
    });
    const second = refundEmailAlertKey({
      paymentId: "payments_1",
      refundId: "re_2",
      idempotencyKey: "refund-email:payments_1:re_2",
      providerReference: "ch_1",
      refundAmount: "5.00",
    });
    expect(first).not.toBe(second);
  });
