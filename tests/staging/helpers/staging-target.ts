import { expect } from "@playwright/test";

/**
 * Staging-only guardrails for the deployed smoke suite.
 *
 * These checks are intentionally strict: the suite is wired to run after a
 * staging deploy, and a misconfigured `PLAYWRIGHT_TEST_BASE_URL` must fail
 * loudly instead of exercising production. Nothing in this file reads or
 * prints a secret value.
 */

/** Hosts that serve real customers. Never a valid smoke target. */
const PRODUCTION_HOSTS = new Set([
  "mentorships.huckleberry.art",
  "www.mentorships.huckleberry.art",
  // `dev.` is a production redirect today and was the live app before the
  // cutover; treating it as production is the fail-closed choice.
  "dev.mentorships.huckleberry.art",
]);

const CANONICAL_STAGING_HOST = "staging.mentorships.huckleberry.art";

/**
 * The isolated staging Convex deployment. `/api/health` reports the Convex
 * slug from the app's own env, so `environment: "staging"` alone does not
 * prove the app is not pointing at production data. Asserting the known
 * staging deployment closes that gap. Override with
 * STAGING_EXPECTED_CONVEX_DEPLOYMENT if staging is ever recreated.
 */
const DEFAULT_STAGING_CONVEX_DEPLOYMENT = "hardy-alligator-227";

export function expectedStagingConvexDeployment(): string {
  return (
    process.env.STAGING_EXPECTED_CONVEX_DEPLOYMENT ||
    DEFAULT_STAGING_CONVEX_DEPLOYMENT
  );
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/** Returns the configured staging base URL or throws with an actionable message. */
export function resolveStagingBaseUrl(): string {
  const raw = process.env.PLAYWRIGHT_TEST_BASE_URL ?? process.env.STAGING_BASE_URL;
  if (!raw) {
    throw new Error(
      "No staging target configured. Set PLAYWRIGHT_TEST_BASE_URL (or STAGING_BASE_URL) " +
        `to ${`https://${CANONICAL_STAGING_HOST}`}.`
    );
  }
  return raw;
}

/**
 * Refuses non-staging hosts. `STAGING_ALLOW_NONCANONICAL_HOST=1` permits a
 * Vercel preview host ending in `.vercel.app`; it never permits a production
 * host. Localhost is allowed for dry runs against a local build.
 */
export function assertStagingTarget(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid staging base URL: ${rawUrl}`);
  }

  const host = url.hostname.toLowerCase();

  if (PRODUCTION_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run the staging smoke suite against production host "${host}". ` +
        "This suite must only target staging."
    );
  }

  const allowPreview = process.env.STAGING_ALLOW_NONCANONICAL_HOST === "1";
  const isLocal = LOCAL_HOSTS.has(host);
  const isCanonicalStaging = host === CANONICAL_STAGING_HOST;
  const isAllowedPreview = allowPreview && host.endsWith(".vercel.app");

  if (!isLocal && !isCanonicalStaging && !isAllowedPreview) {
    throw new Error(
      `Host "${host}" is not an approved staging target. ` +
        `Use ${CANONICAL_STAGING_HOST}, localhost, or set ` +
        "STAGING_ALLOW_NONCANONICAL_HOST=1 for a Vercel preview."
    );
  }

  if (!isLocal && url.protocol !== "https:") {
    throw new Error(`Staging target must use HTTPS (got ${url.protocol}//${host}).`);
  }

  return url;
}

/**
 * Refuses live payment credentials in the test runner's environment.
 *
 * The smoke suite never charges anyone: the checkout assertion creates a
 * Stripe Checkout *session* and requires it to be test-mode (`cs_test_`).
 * If a live key is present locally, the run is misconfigured and must stop
 * before it can create a live session.
 */
export function assertNoLivePaymentKeys(): void {
  const keys = [
    "STRIPE_SECRET_KEY",
    "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
    "STRIPE_PUBLISHABLE_KEY",
  ] as const;

  for (const name of keys) {
    const value = process.env[name];
    if (!value) continue;
    if (value.startsWith("sk_live_") || value.startsWith("pk_live_")) {
      throw new Error(
        `${name} is a live Stripe key. The staging smoke suite must run with ` +
          "Stripe test credentials only; refusing to continue."
      );
    }
  }
}

/** Verifies the health payload proves this is the isolated staging environment. */
export function expectStagingHealth(body: unknown): void {
  const payload = body as {
    success?: boolean;
    data?: {
      status?: string;
      environment?: string;
      commit?: string;
      convexDeployment?: string | null;
      convexClientDeployment?: string | null;
      convexDeploymentMismatch?: boolean;
    };
  };

  expect(payload.success).toBe(true);
  expect(payload.data?.status).toBe("healthy");
  expect(payload.data?.environment).toBe("staging");
  expect(payload.data?.convexDeploymentMismatch).toBe(false);

  // The Vercel environment label and the Convex slug are independent: a
  // staging deployment configured with production Convex URLs would still
  // report `environment: "staging"` with matching (production) names. Pin the
  // known staging deployment so the suite cannot write through to prod.
  const expectedDeployment = expectedStagingConvexDeployment();
  expect(payload.data?.convexDeployment).toBe(expectedDeployment);
  expect(payload.data?.convexClientDeployment).toBe(expectedDeployment);

  const expectedSha = process.env.STAGING_EXPECTED_SHA;
  if (expectedSha) {
    expect(payload.data?.commit).toBe(expectedSha);
  }

  // A health payload must never carry payment or webhook secret material.
  const serialized = JSON.stringify(payload);
  expect(serialized).not.toMatch(/sk_live_|pk_live_|whsec_|sk_test_[A-Za-z0-9]{10,}/);
}
