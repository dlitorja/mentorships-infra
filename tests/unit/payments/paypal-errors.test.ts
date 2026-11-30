import { describe, expect, it } from "vitest";
import { toPayPalOrderError } from "../../../packages/payments/src/paypal/orders";
import { describeProviderError } from "../../../apps/platform/lib/checkout-errors";

describe("PayPal error surfacing", () => {
  it("keeps the SDK's OAuth code and status", () => {
    const wrapped = toPayPalOrderError({
      statusCode: 401,
      message: "",
      result: {
        name: "invalid_client",
        message: "Client Authentication failed",
      },
    });

    expect(wrapped.statusCode).toBe(401);
    expect(wrapped.code).toBe("invalid_client");
    expect(wrapped.message).toContain("Client Authentication failed");
  });

  it("feeds the checkout failure fields", () => {
    const failure = describeProviderError(
      toPayPalOrderError({
        statusCode: 401,
        result: { name: "invalid_client", message: "Client Authentication failed" },
      })
    );

    expect(failure.code).toBe("invalid_client");
    expect(failure.statusCode).toBe(401);
    expect(failure.message).toBe("Client Authentication failed");
  });

  it("falls back safely when the provider gives nothing", () => {
    const failure = describeProviderError({});
    expect(failure.code).toBeNull();
    expect(failure.message).toBe("Provider request failed");
  });
});
