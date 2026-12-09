import { expect, test, type Page } from "@playwright/test";
import {
  assertNoLivePaymentKeys,
  assertStagingTarget,
  expectStagingHealth,
  resolveStagingBaseUrl,
} from "./helpers/staging-target";

/**
 * Minimal post-deploy smoke suite for the deployed **staging** app.
 *
 * Scope (deliberately small):
 *   1. health + integration configuration endpoints
 *   2. the sign-in surface and the signed-out auth gate
 *   3. an authenticated dashboard load
 *   4. a Stripe TEST-mode checkout session for a session pack (no payment)
 *   5. webhook endpoints reject unsigned/malformed deliveries
 *   6. staging stays non-indexable
 *
 * Guardrails:
 *   - Production hosts are rejected before any request is made.
 *   - Live Stripe keys in the runner environment are rejected.
 *   - The suite never completes a payment and never writes to production.
 *
 * Authentication needs a Clerk **development-instance** test user (email
 * containing `+clerk_test`), supplied as `STAGING_SMOKE_USER_EMAIL`. Clerk
 * test mode accepts code `424242` without sending mail. When the variable is
 * absent, the authenticated checks are reported as skipped rather than
 * failing — the public checks still gate the deploy.
 */

const baseUrl = resolveStagingBaseUrl();
// Fails fast, before any request, if the target is not staging.
assertStagingTarget(baseUrl);
const testUserEmail = process.env.STAGING_SMOKE_USER_EMAIL ?? "";

test.beforeAll(() => {
  assertNoLivePaymentKeys();
});

test.describe("staging deployment", () => {
  test("health reports the isolated staging environment", async ({ request }) => {
    const response = await request.get("/api/health");
    expect(response.status()).toBe(200);
    expectStagingHealth(await response.json());
  });

  test("integration health endpoints are reachable", async ({ request }) => {
    const endpoints = [
      { path: "/api/health/stripe", configuredStatus: "healthy" },
      { path: "/api/health/paypal", configuredStatus: "healthy" },
      { path: "/api/health/email", configuredStatus: "healthy" },
      { path: "/api/health/redis", configuredStatus: "healthy" },
      // Inngest health is optional: it reports `not_configured` when the org
      // API key is absent. A configured deployment must still be healthy.
      { path: "/api/health/inngest", configuredStatus: null },
    ] as const;

    for (const endpoint of endpoints) {
      const response = await request.get(endpoint.path);
      expect(response.status(), `${endpoint.path} should return 200`).toBe(200);

      const body = await response.json();
      expect(body.success, `${endpoint.path} success flag`).toBe(true);

      if (endpoint.configuredStatus) {
        expect(body.data?.status, `${endpoint.path} status`).toBe(
          endpoint.configuredStatus
        );
      } else if (body.data?.configured === true) {
        expect(body.data?.status, `${endpoint.path} configured status`).toBe(
          "healthy"
        );
      }
    }
  });

  test("staging Stripe is in TEST mode with a staging webhook", async ({
    request,
  }) => {
    const response = await request.get("/api/health/stripe");
    expect(response.status()).toBe(200);

    const body = await response.json();
    expect(body.data?.stripe?.connected).toBe(true);
    // The suite creates a Checkout session; it must never do that with a live
    // key. This is checked before the authenticated checkout test as well.
    expect(body.data?.stripe?.mode).toBe("test");
    expect(body.data?.stripe?.webhooks?.livemode).not.toBe(true);
    expect(body.data?.stripe?.webhooks?.matchingThisDeployment).toBe(true);
  });

  test("staging is not indexable and does not expose live keys", async ({
    request,
  }) => {
    for (const path of ["/", "/sign-in"]) {
      const response = await request.get(path);
      expect(response.status(), `${path} should load`).toBe(200);

      const robots = response.headers()["x-robots-tag"] ?? "";
      expect(robots, `${path} must stay noindex`).toMatch(/noindex/i);

      const body = await response.text();
      expect(body, `${path} must not embed live Stripe keys`).not.toMatch(
        /pk_live_|sk_live_/
      );
    }
  });

  test("sign-in page renders the Clerk sign-in surface", async ({ request }) => {
    const response = await request.get("/sign-in");
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/html");

    const html = await response.text();
    expect(html.toLowerCase()).toContain("clerk");
    expect(html).not.toContain("pk_live_");
  });

  test("signed-out users are redirected from the dashboard to sign-in", async ({
    request,
  }) => {
    const response = await request.get("/workspace", { maxRedirects: 0 });

    expect([302, 307, 308]).toContain(response.status());
    const location = response.headers()["location"] ?? "";
    expect(location).toContain("/sign-in");
    expect(location).toContain("workspace");
  });
});

test.describe("payment webhooks", () => {
  test("Stripe rejects a delivery without a signature", async ({ request }) => {
    const response = await request.post("/api/webhooks/stripe", {
      data: { type: "checkout.session.completed" },
    });

    expect(response.status()).toBe(400);
    const text = await response.text();
    expect(text).toMatch(/signature/i);
    expect(text).not.toMatch(/sk_live_|whsec_|sk_test_[A-Za-z0-9]{10,}/);
  });

  test("Stripe rejects an invalid signature", async ({ request }) => {
    const response = await request.post("/api/webhooks/stripe", {
      headers: { "stripe-signature": "t=1,v1=deadbeef" },
      data: { type: "checkout.session.completed" },
    });

    expect(response.status()).toBe(400);
    expect(await response.text()).not.toMatch(/sk_live_|whsec_/);
  });

  test("PayPal rejects a malformed unsigned delivery", async ({ request }) => {
    const response = await request.post("/api/webhooks/paypal", { data: {} });

    // The route must not accept an unsigned delivery. Today malformed bodies
    // reach signature verification and return 400/500 depending on the
    // provider client, so assert "not accepted" and surface a non-blocking
    // warning when the rejection is a 5xx rather than a clean 4xx.
    expect(response.status()).toBeGreaterThanOrEqual(400);
    expect(response.status()).not.toBe(200);

    if (response.status() >= 500) {
      test.info().annotations.push({
        type: "warning",
        description:
          "PayPal webhook returned a 5xx for a malformed payload; the delivery " +
          "was rejected but a 4xx would be the cleaner contract.",
      });
    }

    expect(await response.text()).not.toMatch(/sk_live_|whsec_/);
  });

  test("Clerk rejects an unsigned delivery", async ({ request }) => {
    const response = await request.post("/api/webhooks/clerk", { data: {} });
    expect(response.status()).toBe(400);
  });
});

test.describe("authenticated staging flows", () => {
  test.skip(
    !testUserEmail,
    "STAGING_SMOKE_USER_EMAIL is not set. Add a Clerk development-instance " +
      "test user (email containing +clerk_test) to run the sign-in, dashboard, " +
      "and Stripe TEST checkout checks."
  );

  test.beforeEach(async ({ page }) => {
    await signInWithClerkTestUser(page, testUserEmail);
  });

  test("test user can load the dashboard", async ({ page }) => {
    const response = await page.goto("/workspace", {
      waitUntil: "domcontentloaded",
    });

    expect(response?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toMatch(
      /^\/(workspace|dashboard|onboarding)(\/|$)/
    );

    const body = page.locator("body");
    await expect(body).not.toContainText(/Application error/i);
    await expect(body).not.toContainText(/Internal Server Error/i);
    // The app's GlobalError screen says "Something went wrong" and otherwise
    // has a non-empty body; reject it explicitly.
    await expect(body).not.toContainText(/Something went wrong/i);
    // A client crash after a 200 document response would still leave the body
    // text, so require the protected chrome to render.
    await expect(page.locator("nav").first()).toBeVisible({ timeout: 15_000 });
  });

  test("session pack checkout creates a Stripe TEST session", async ({
    page,
  }) => {
    // Prove test mode before creating anything. `assertNoLivePaymentKeys`
    // only sees the runner's env; this checks the deployed app.
    const stripeHealth = await page.request.get("/api/health/stripe");
    expect(stripeHealth.status()).toBe(200);
    const stripeData = await stripeHealth.json();
    expect(
      stripeData.data?.stripe?.mode,
      "Refusing to create a checkout session: staging is not on Stripe TEST keys"
    ).toBe("test");

    const productsResponse = await page.request.get("/api/products");
    expect(productsResponse.status()).toBe(200);

    const products = (await productsResponse.json()) as {
      items?: Array<{ id?: string }>;
    };
    const pinnedPackId = process.env.STAGING_SMOKE_PACK_ID ?? "";
    const candidates = pinnedPackId
      ? [pinnedPackId]
      : (products.items ?? [])
          .map((item) => item.id)
          .filter((id): id is string => Boolean(id))
          .slice(0, 10);

    const checkout = await createStripeCheckoutSession(page, candidates);

    test.skip(
      !checkout,
      "No Stripe-enabled staging product is seeded. Seed one Stripe TEST " +
        "product (or set STAGING_SMOKE_PACK_ID) to exercise the checkout flow."
    );

    const url = checkout?.url ?? "";
    expect(url, "checkout response should include a Stripe URL").toBeTruthy();

    const checkoutUrl = new URL(url);
    expect(checkoutUrl.hostname).toBe("checkout.stripe.com");
    // This is the whole point of the check: proving staging is on TEST keys.
    expect(url).toContain("cs_test_");
    expect(url).not.toContain("cs_live_");
  });
});

/**
 * Creates a Stripe Checkout session for the first candidate pack that is
 * Stripe-enabled. `/api/products` does not expose payment-provider fields, so
 * a PayPal-only product rejects Stripe checkout with a 400 before creating a
 * session; skip those and try the next candidate. Any other rejection fails
 * the test (a price mismatch is a real staging configuration problem).
 */
async function createStripeCheckoutSession(
  page: Page,
  candidates: string[]
): Promise<{ url: string } | null> {
  for (const packId of candidates) {
    const response = await page.request.post("/api/checkout/stripe", {
      data: { packId },
    });

    if (response.status() === 200) {
      return (await response.json()) as { url: string };
    }

    const detail = await response.text();
    if (
      response.status() === 400 &&
      /Stripe price ID not configured/i.test(detail)
    ) {
      continue;
    }

    expect(
      response.status(),
      `Stripe checkout for pack ${packId} failed: ${detail}`
    ).toBe(200);
  }

  return null;
}

/**
 * Signs in through the Clerk-hosted UI using a development-instance test
 * user. Clerk test mode short-circuits the emailed code with `424242`.
 */
async function signInWithClerkTestUser(
  page: Page,
  email: string
): Promise<void> {
  await page.goto("/sign-in", { waitUntil: "domcontentloaded" });

  const emailInput = page
    .locator('input[name="emailAddress"], input[type="email"]')
    .first();
  await emailInput.waitFor({ state: "visible", timeout: 20_000 });
  await emailInput.fill(email);

  const continueButton = page
    .getByRole("button", { name: /continue|sign in|magic link/i })
    .first();
  await continueButton.click();

  // Preferred path: Clerk test mode shows a one-time-code input.
  const codeInput = page
    .locator(
      'input[name="code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]'
    )
    .first();

  const codeVisible = await codeInput
    .waitFor({ state: "visible", timeout: 15_000 })
    .then(() => true)
    .catch(() => false);

  if (codeVisible) {
    await codeInput.fill("424242");
    await page
      .getByRole("button", { name: /continue|verify|sign in/i })
      .first()
      .click();
  } else {
    // Some Clerk versions render the test verification URL inline instead.
    const verifyLink = page
      .locator('a[href*="verify"], a:has-text("Verify")')
      .first();

    const linkVisible = await verifyLink
      .waitFor({ state: "visible", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);

    if (!linkVisible) {
      throw new Error(
        "Could not complete Clerk test-mode sign-in. STAGING_SMOKE_USER_EMAIL " +
          "must be a Clerk development-instance test user (email containing " +
          "+clerk_test) so Clerk accepts code 424242 without sending mail."
      );
    }
    await verifyLink.click();
  }

  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), {
    timeout: 30_000,
  });
}
