import { describe, expect, it } from "vitest";
import { failedPaymentTriggerData } from "./failed-payment-failure";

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
