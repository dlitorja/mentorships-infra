import { describe, expect, it, vi } from "vitest";
import {
  failedPaymentTriggerData,
  handleFailedPaymentFailure,
} from "./failed-payment-failure";

describe("failedPaymentTriggerData", () => {
  it("reads the original trigger nested in an Inngest failure event", () => {
    expect(
      failedPaymentTriggerData({
        function_id: "process-stripe-failed-payment",
        run_id: "run_1",
        error: { message: "boom" },
        event: { data: { invoiceId: "in_1", livemode: true } },
      })
    ).toEqual({ invoiceId: "in_1", livemode: true });
  });

  it("falls back to a flat trigger payload", () => {
    expect(
      failedPaymentTriggerData({ invoiceId: "in_2", livemode: false })
    ).toEqual({ invoiceId: "in_2", livemode: false });
  });

  it("treats a missing livemode as not live", () => {
    expect(failedPaymentTriggerData(undefined)).toEqual({
      invoiceId: undefined,
      livemode: false,
    });
  });
});

describe("handleFailedPaymentFailure", () => {
  it("pages ops for a live failure using the nested trigger", async () => {
    const sendAlert = vi.fn().mockResolvedValue({ sent: true });
    const logError = vi.fn();

    await handleFailedPaymentFailure({
      error: new Error("boom"),
      event: {
        data: {
          function_id: "process-stripe-failed-payment",
          run_id: "run_1",
          error: { message: "boom" },
          event: { data: { invoiceId: "in_live_1", livemode: true } },
        },
      },
      sendAlert,
      logError,
    });

    expect(sendAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: "critical",
        event: "stripe.invoice.payment_failed.worker_failed",
        entityId: "in_live_1",
        context: expect.objectContaining({ invoiceId: "in_live_1" }),
      })
    );
    expect(logError).not.toHaveBeenCalled();
  });

  it("keeps a non-live failure log-only", async () => {
    const sendAlert = vi.fn();
    const logError = vi.fn();

    await handleFailedPaymentFailure({
      error: new Error("boom"),
      event: {
        data: {
          event: { data: { invoiceId: "in_test_1", livemode: false } },
        },
      },
      sendAlert,
      logError,
    });

    expect(sendAlert).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      "[failed-payment][dry-run] worker exhausted retries",
      "boom"
    );
  });
});
