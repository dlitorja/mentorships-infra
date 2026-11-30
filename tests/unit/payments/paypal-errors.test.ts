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

  it("captures field details and the debug id from a 400", () => {
    const failure = describeProviderError({
      statusCode: 400,
      result: {
        name: "INVALID_REQUEST",
        message: "Request is not well-formed, syntactically incorrect, or violates schema.",
        debug_id: "debug-abc",
        details: [
          {
            field: "/application_context/return_url",
            issue: "INVALID_PARAMETER_VALUE",
            description: "The URL is not valid.",
          },
        ],
      },
    });

    expect(failure.code).toBe("INVALID_REQUEST");
    expect(failure.statusCode).toBe(400);
    expect(failure.debugId).toBe("debug-abc");
    expect(failure.details[0]).toContain("/application_context/return_url");
    expect(failure.details[0]).toContain("INVALID_PARAMETER_VALUE");
  });

  it("captures a 422 capture decline with the actionable issue", () => {
    const wrapped = toPayPalOrderError(
      {
        statusCode: 422,
        // The SDK throws with an empty message and the provider body in result.
        message: "",
        result: {
          name: "UNPROCESSABLE_ENTITY",
          message: "The requested action could not be performed.",
          debug_id: "debug-decline",
          details: [
            {
              issue: "INSTRUMENT_DECLINED",
              description: "The instrument presented was declined.",
            },
          ],
        },
      },
      "capture"
    );

    expect(wrapped.message).toContain("Failed to capture PayPal order");
    expect(wrapped.message).toContain("HTTP 422");
    expect(wrapped.message).toContain("debug_id=debug-decline");

    const failure = describeProviderError(wrapped);
    expect(failure.statusCode).toBe(422);
    expect(failure.code).toBe("UNPROCESSABLE_ENTITY");
    expect(failure.issue).toBe("INSTRUMENT_DECLINED");
    expect(failure.debugId).toBe("debug-decline");
  });

  it("falls back safely when the provider gives nothing", () => {
    const failure = describeProviderError({});
    expect(failure.code).toBeNull();
    expect(failure.message).toBe("Provider request failed");
  });
});

import { resolvePayPalInvoiceId } from "../../../packages/payments/src/paypal/orders";

describe("PayPal invoice id", () => {
  it("uses the Convex order id from the JSON-encoded custom id", () => {
    expect(
      resolvePayPalInvoiceId({
        orderId: JSON.stringify({ orderId: "js73vd25yzvw4qmv37b4s1v2yx8k6rnz", packId: "pack_1" }),
        paypalProductId: "PROD-STATIC",
      })
    ).toBe("js73vd25yzvw4qmv37b4s1v2yx8k6rnz");
  });

  it("accepts a raw order id", () => {
    expect(
      resolvePayPalInvoiceId({
        orderId: "js73vd25yzvw4qmv37b4s1v2yx8k6rnz",
      })
    ).toBe("js73vd25yzvw4qmv37b4s1v2yx8k6rnz");
  });

  it("never falls back to the static product id", () => {
    const a = resolvePayPalInvoiceId({ paypalProductId: "PROD-STATIC" });
    const b = resolvePayPalInvoiceId({ paypalProductId: "PROD-STATIC" });

    expect(a).not.toBe("PROD-STATIC");
    // Two orders must not share an invoice id.
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9._-]{1,127}$/);
    expect(b).toMatch(/^[A-Za-z0-9._-]{1,127}$/);
  });

  it("sanitizes an id PayPal would reject", () => {
    const id = resolvePayPalInvoiceId({ orderId: "order #1/with spaces" });
    expect(id).toMatch(/^[A-Za-z0-9._-]{1,127}$/);
    expect(id).not.toContain("#");
    expect(id).not.toContain("/");
  });
});
