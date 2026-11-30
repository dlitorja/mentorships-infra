import { describe, expect, it } from "vitest";
import { resolveCheckoutParams } from "./params";

function params(query: string) {
  return new URLSearchParams(query);
}

describe("resolveCheckoutParams", () => {
  it("uses PayPal's token for capture and our id for status", () => {
    const result = resolveCheckoutParams(
      params("token=PAYPAL-ORDER&checkout_order_id=CONVEX-ORDER&PayerID=XYZ")
    );

    expect(result.paypalOrderId).toBe("PAYPAL-ORDER");
    expect(result.orderId).toBe("CONVEX-ORDER");
    expect(result.isPayPalReturn).toBe(true);
    expect(result.stripeSessionId).toBeNull();
  });

  it("falls back to order_id for older PayPal links", () => {
    const result = resolveCheckoutParams(
      params("order_id=PAYPAL-OLD&checkout_order_id=CONVEX-2")
    );

    expect(result.paypalOrderId).toBe("PAYPAL-OLD");
    expect(result.orderId).toBe("CONVEX-2");
    expect(result.isPayPalReturn).toBe(true);
  });

  it("never treats a Stripe return as a PayPal return", () => {
    const result = resolveCheckoutParams(
      params("session_id=cs_test_123&checkout_order_id=CONVEX-3")
    );

    expect(result.stripeSessionId).toBe("cs_test_123");
    expect(result.paypalOrderId).toBeNull();
    expect(result.isPayPalReturn).toBe(false);
  });

  it("handles a missing query string", () => {
    const result = resolveCheckoutParams(null);
    expect(result.orderId).toBeNull();
    expect(result.isPayPalReturn).toBe(false);
  });
});
