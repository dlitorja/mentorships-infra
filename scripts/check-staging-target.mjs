#!/usr/bin/env node
/**
 * Staging target guardrail for the post-deploy smoke workflow.
 *
 * Fails fast, before Playwright installs a browser, when:
 *   - the target is missing or is a production host
 *   - the target is not HTTPS (localhost excepted)
 *   - `/api/health` does not report the isolated staging environment
 *   - the staging Convex client and server deployments disagree
 *   - STAGING_EXPECTED_SHA is set and the deployed commit differs
 *
 * Usage:
 *   STAGING_BASE_URL=https://staging.mentorships.huckleberry.art \
 *     node scripts/check-staging-target.mjs
 *
 * Prints only non-secret deployment identity (host, environment, commit,
 * Convex deployment slug). Keep this allowlist in sync with
 * tests/staging/helpers/staging-target.ts.
 */

const PRODUCTION_HOSTS = new Set([
  "mentorships.huckleberry.art",
  "www.mentorships.huckleberry.art",
  "dev.mentorships.huckleberry.art",
]);
const CANONICAL_STAGING_HOST = "staging.mentorships.huckleberry.art";
const DEFAULT_STAGING_CONVEX_DEPLOYMENT = "hardy-alligator-227";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function fail(message) {
  console.error(`staging-target: ${message}`);
  process.exit(1);
}

const rawUrl =
  process.argv[2] ||
  process.env.STAGING_BASE_URL ||
  process.env.PLAYWRIGHT_TEST_BASE_URL ||
  "";

if (!rawUrl) {
  fail(
    "no target configured. Pass the staging URL or set STAGING_BASE_URL " +
      `(expected https://${CANONICAL_STAGING_HOST}).`
  );
}

let url;
try {
  url = new URL(rawUrl);
} catch {
  fail(`invalid URL: ${rawUrl}`);
}

const host = url.hostname.toLowerCase();

if (PRODUCTION_HOSTS.has(host)) {
  fail(
    `refusing production host "${host}". The smoke suite is staging-only; ` +
      "production verification has its own health gate."
  );
}

const isLocal = LOCAL_HOSTS.has(host);
const isCanonical = host === CANONICAL_STAGING_HOST;
const allowPreview = process.env.STAGING_ALLOW_NONCANONICAL_HOST === "1";
const isPreview = allowPreview && host.endsWith(".vercel.app");

if (!isLocal && !isCanonical && !isPreview) {
  fail(
    `host "${host}" is not an approved staging target. Use ` +
      `${CANONICAL_STAGING_HOST}, localhost, or set ` +
      "STAGING_ALLOW_NONCANONICAL_HOST=1 for a Vercel preview."
  );
}

if (!isLocal && url.protocol !== "https:") {
  fail(`staging target must use HTTPS (got ${url.protocol}//${host}).`);
}

for (const name of [
  "STRIPE_SECRET_KEY",
  "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY",
  "STRIPE_PUBLISHABLE_KEY",
]) {
  const value = process.env[name];
  if (value && (value.startsWith("sk_live_") || value.startsWith("pk_live_"))) {
    fail(
      `${name} is a live Stripe key. Run the staging smoke suite with Stripe ` +
        "test credentials only."
    );
  }
}

const healthUrl = new URL("/api/health", url).toString();

let response;
try {
  response = await fetch(healthUrl, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
} catch (error) {
  fail(
    `could not reach ${healthUrl}: ${error instanceof Error ? error.message : String(error)}`
  );
}

if (!response.ok) {
  fail(`${healthUrl} returned HTTP ${response.status}.`);
}

let body;
try {
  body = await response.json();
} catch {
  fail(`${healthUrl} did not return JSON.`);
}

const data = body?.data ?? {};
const problems = [];

if (body?.success !== true) problems.push("health success flag is not true");
if (data.status !== "healthy") problems.push(`health status is "${data.status}"`);
if (data.environment !== "staging") {
  problems.push(`environment is "${data.environment}", expected "staging"`);
}
if (data.convexDeploymentMismatch !== false) {
  problems.push("staging Convex server/client deployments disagree");
}

// `environment` comes from Vercel, not from the Convex URL. A staging build
// pointing at production Convex would still report "staging" with matching
// names, so pin the known staging deployment before any test writes.
const expectedDeployment =
  process.env.STAGING_EXPECTED_CONVEX_DEPLOYMENT ||
  DEFAULT_STAGING_CONVEX_DEPLOYMENT;
if (data.convexDeployment !== expectedDeployment) {
  problems.push(
    `Convex deployment is "${data.convexDeployment}", expected "${expectedDeployment}"`
  );
}
if (data.convexClientDeployment !== expectedDeployment) {
  problems.push(
    `Convex client deployment is "${data.convexClientDeployment}", expected "${expectedDeployment}"`
  );
}

const expectedSha = process.env.STAGING_EXPECTED_SHA;
if (expectedSha && data.commit !== expectedSha) {
  problems.push(
    `deployed commit is "${data.commit}", expected "${expectedSha}"`
  );
}

if (problems.length > 0) {
  fail(`staging is not ready for smoke tests:\n  - ${problems.join("\n  - ")}`);
}

console.log(
  [
    "staging-target: OK",
    `  host:        ${host}`,
    `  environment: ${data.environment}`,
    `  commit:      ${data.commit ?? "unknown"}`,
    `  convex:      ${data.convexDeployment}`,
  ].join("\n")
);
