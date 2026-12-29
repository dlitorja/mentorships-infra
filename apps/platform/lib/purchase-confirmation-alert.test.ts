import { describe, expect, it } from "vitest";
import { sanitizeAlertContext } from "./ops-alerts";
import {
  purchaseConfirmationFailureContext,
  recipientDomainFromEmail,
} from "./purchase-confirmation-alert";

describe("recipientDomainFromEmail", () => {
  it("returns only the lower-cased domain", () => {
    expect(recipientDomainFromEmail("Buyer+Tag@Example.COM")).toBe(
      "example.com"
    );
  });

  it("returns null for missing or malformed addresses", () => {
    expect(recipientDomainFromEmail(undefined)).toBeNull();
    expect(recipientDomainFromEmail("")).toBeNull();
    expect(recipientDomainFromEmail("not-an-email")).toBeNull();
    expect(recipientDomainFromEmail("buyer@localhost")).toBeNull();
  });
});

describe("purchaseConfirmationFailureContext", () => {
  it("includes the Resend reason and recipient domain but no full address", () => {
    const context = purchaseConfirmationFailureContext({
      orderId: "orders_1",
      provider: "stripe",
      email: "buyer@example.com",
      errorReason: "Resend rejected buyer@example.com: mailbox full",
    });

    expect(context).toMatchObject({
      orderId: "orders_1",
      provider: "stripe",
      recipientDomain: "example.com",
    });
    expect(context.error).toContain("mailbox full");

    const safe = sanitizeAlertContext(context);
    expect(safe).not.toBeNull();
    expect(safe).toContain("mailbox full");
    expect(safe).toContain("example.com");
    expect(safe).not.toContain("buyer@example.com");
  });

  it("omits email-bearing purchaseId strings from sanitized alert context", () => {
    const context = purchaseConfirmationFailureContext({
      orderId: "orders_3",
      provider: "stripe",
      email: "buyer@example.com",
      errorReason:
        "purchaseId kajabi:purchase.created:off_test:tx_test:buyer@example.com failed",
    });
    const safe = sanitizeAlertContext(context);
    expect(safe).not.toBeNull();
    expect(safe).not.toContain("buyer@example.com");
    expect(safe).toContain("[email]");
    expect(safe).toContain("orders_3");
  });

  it("preserves the PayPal provider and a skip reason", () => {
    const context = purchaseConfirmationFailureContext({
      orderId: "orders_2",
      provider: "paypal",
      email: "buyer@another.test",
      errorReason: "Email provider not configured (dev)",
    });

    expect(context).toMatchObject({
      provider: "paypal",
      recipientDomain: "another.test",
      error: "Email provider not configured (dev)",
    });
  });
});
