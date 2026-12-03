import { expect, test } from "vitest";
import { resolvePayPalInvoiceId } from "./orders";

test("uses the Convex order id as the invoice id", () => {
  expect(resolvePayPalInvoiceId({ orderId: "orders_123" })).toBe("orders_123");
});

test("unwraps the JSON-encoded customId", () => {
  expect(
    resolvePayPalInvoiceId({
      orderId: JSON.stringify({ orderId: "orders_123", packId: "products_1" }),
    })
  ).toBe("orders_123");
});

test("a retry attempt gets a fresh invoice id", () => {
  expect(resolvePayPalInvoiceId({ orderId: "orders_123", attempt: 2 })).toBe(
    "orders_123-2"
  );
});

test("the attempt suffix also applies to the JSON form", () => {
  expect(
    resolvePayPalInvoiceId({
      orderId: JSON.stringify({ orderId: "orders_123" }),
      attempt: 3,
    })
  ).toBe("orders_123-3");
});
