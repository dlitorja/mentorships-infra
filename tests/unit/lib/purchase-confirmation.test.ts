import { describe, expect, it } from "vitest";
import { buildPurchaseConfirmationEmail } from "../../../apps/platform/inngest/functions/payments/purchase-confirmation";

describe("buildPurchaseConfirmationEmail", () => {
  const base = {
    instructorName: "Peter Mohrbacher",
    sessionsCount: 1,
    pricePaid: "5.00",
    currency: "USD",
    baseUrl: "https://app.example.com",
  };

  it("embeds the sign-in ticket URL as the call to action", () => {
    const { html, hasSignInLink } = buildPurchaseConfirmationEmail({
      ...base,
      signInUrl: "https://clerk.example.com/v1/tickets/accept?ticket=abc",
    });

    expect(hasSignInLink).toBe(true);
    expect(html).toContain('href="https://clerk.example.com/v1/tickets/accept?ticket=abc"');
    expect(html).toContain("Open my dashboard");
    // The plain sign-in page is only the expired-link fallback, never the CTA.
    expect(html).not.toContain(">Sign in to your account</a>");
  });

  it("includes the order id and payment reference", () => {
    const { html } = buildPurchaseConfirmationEmail({
      ...base,
      signInUrl: "https://clerk.example.com/v1/tickets/accept?ticket=abc",
      orderId: "js7ahgp23ra5y37cswb31mmdp18k6gf8",
      paymentReference: "7UW8712139939904U",
      paymentProvider: "paypal",
    });

    expect(html).toContain("Order js7ahgp23ra5y37cswb31mmdp18k6gf8");
    expect(html).toContain("PayPal payment 7UW8712139939904U");
  });

  it("falls back to account creation when no ticket URL is available", () => {
    const { html, hasSignInLink } = buildPurchaseConfirmationEmail({
      ...base,
      signInUrl: null,
    });

    expect(hasSignInLink).toBe(false);
    expect(html).toContain("https://app.example.com/sign-up");
    expect(html).toContain("Create your account");
  });
});
