import { expect, test } from "vitest";
import { buildRefundEmail } from "./refund-email";

const base = {
  studentName: "Ada Lovelace",
  instructorName: "Grace Hopper",
  refundAmount: "1.00",
  currency: "usd",
  reason: "Requested by customer",
  customReason: null,
  dashboardUrl: "https://example.com/dashboard",
  provider: "paypal" as const,
  providerReference: "REF-1",
};

test("refund receipt includes the order id in the body and headers", () => {
  const email = buildRefundEmail({ ...base, orderId: "orders_abc123" });

  expect(email.text).toContain("Order: orders_abc123");
  expect(email.html).toContain("orders_abc123");
  expect(email.headers["X-Order-Id"]).toBe("orders_abc123");
  // The provider reference stays separate from the order id.
  expect(email.headers["X-Email-Type"]).toBe("refund");
  expect(email.text).toContain("Reference: REF-1");
});

test("refund receipt omits the order row and header when no order id is known", () => {
  const email = buildRefundEmail({ ...base, orderId: null });

  expect(email.text).not.toContain("Order:");
  expect(email.headers["X-Order-Id"]).toBeUndefined();
});
