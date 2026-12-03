import { describe, expect, it } from "vitest";
import { describeProviderError } from "./checkout-errors";

/**
 * PayPal puts the actionable reason in `details[0].issue` and the generic
 * `UNPROCESSABLE_ENTITY` in `name`. Checkout's retry decision and the Admin
 * failure column both read the issue, so a regression here silently reopens
 * the `DUPLICATE_INVOICE_ID` dead-end.
 */
describe("describeProviderError", () => {
  it("separates the field issue from the generic PayPal error name", () => {
    // Same shape `toPayPalOrderError` produces: the provider body is on
    // `result`, and the thrown message alone only carries the generic name.
    const error = Object.assign(
      new Error(
        "Failed to create PayPal order (HTTP 422) UNPROCESSABLE_ENTITY: The requested action could not be performed. (debug_id=debug_123)"
      ),
      {
        statusCode: 422,
        code: "UNPROCESSABLE_ENTITY",
        debugId: "debug_123",
        result: {
          name: "UNPROCESSABLE_ENTITY",
          message: "The requested action could not be performed.",
          details: [
            {
              issue: "DUPLICATE_INVOICE_ID",
              description: "Invoice ID has already been used.",
            },
          ],
          debug_id: "debug_123",
        },
      }
    );

    const failure = describeProviderError(error);

    expect(failure.issue).toBe("DUPLICATE_INVOICE_ID");
    expect(failure.code).toBe("UNPROCESSABLE_ENTITY");
    expect(failure.statusCode).toBe(422);
    expect(failure.debugId).toBe("debug_123");
    expect(failure.details).toEqual([
      "DUPLICATE_INVOICE_ID: Invoice ID has already been used.",
    ]);
  });

  it("keeps the issue null for a non-field failure", () => {
    const failure = describeProviderError(
      new Error("socket hang up")
    );

    expect(failure.issue).toBeNull();
    expect(failure.code).toBeNull();
    expect(failure.message).toBe("socket hang up");
  });
});
