#!/usr/bin/env tsx
/**
 * Verify that the Stripe and PayPal webhooks the app relies on point at the
 * environment being checked, and not at the other one.
 *
 * This is the check described in `docs/runbooks/environment-cutover.md` §6. It
 * is read-only: it lists Stripe webhook endpoints and fetches the configured
 * PayPal webhook. It never creates, updates, or deletes anything.
 *
 * Usage:
 *   pnpm tsx scripts/verify-webhook-targets.ts --env staging
 *   pnpm tsx scripts/verify-webhook-targets.ts --env production
 *
 * Environment:
 *   NEXT_PUBLIC_URL          Origin for the environment, e.g.
 *                            https://staging.mentorships.huckleberry.art
 *   STRIPE_SECRET_KEY        sk_test_... for staging, sk_live_... for production
 *   PAYPAL_MODE              sandbox for staging, live for production
 *   PAYPAL_CLIENT_ID         PayPal app client id (same mode as PAYPAL_MODE)
 *   PAYPAL_CLIENT_SECRET     PayPal app client secret
 *   PAYPAL_WEBHOOK_ID        The webhook id the app verifies against
 *
 * The script fails closed before making a network call when the target and the
 * credentials disagree (e.g. a live Stripe key while checking staging), so a
 * local shell holding production credentials cannot accidentally "verify"
 * staging.
 */

import { pathToFileURL } from "node:url";

export type TargetEnvironment = "staging" | "production";

export type WebhookTargetConfig = {
  target: TargetEnvironment;
  baseUrl: string;
  expectedStripeUrl: string;
  expectedPayPalUrl: string;
  forbiddenHosts: string[];
};

export type StripeEndpoint = {
  id?: string;
  url: string;
  status?: string;
};

// `dev.` is still the production platform host until the Phase 1/2 domain
// move, so it is accepted for `--env production` and rejected for staging.
const HOSTS: Record<TargetEnvironment, string[]> = {
  staging: ["staging.mentorships.huckleberry.art"],
  production: [
    "mentorships.huckleberry.art",
    "dev.mentorships.huckleberry.art",
  ],
};

const PAYPAL_API: Record<"sandbox" | "live", string> = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
};

export function parseTarget(argv: string[]): TargetEnvironment {
  const index = argv.indexOf("--env");
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (value !== "staging" && value !== "production") {
    throw new Error(
      "Usage: pnpm tsx scripts/verify-webhook-targets.ts --env staging|production"
    );
  }
  return value;
}

export function normalizeBaseUrl(raw: string | undefined): URL {
  if (!raw) {
    throw new Error("NEXT_PUBLIC_URL is required");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`NEXT_PUBLIC_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`NEXT_PUBLIC_URL must be absolute https, got ${raw}`);
  }
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(
      `NEXT_PUBLIC_URL must be an origin (no path/query/hash), got ${raw}`
    );
  }
  return url;
}

/**
 * Validates target/credential agreement and builds the URLs to compare.
 * Throws before any network call when the environment cannot represent the
 * requested target.
 */
export function buildTargetConfig(
  target: TargetEnvironment,
  env: Record<string, string | undefined>
): WebhookTargetConfig & {
  stripeKey: string;
  paypalMode: string;
  paypalClientId: string;
  paypalClientSecret: string;
  paypalWebhookId: string;
} {
  const base = normalizeBaseUrl(env.NEXT_PUBLIC_URL);
  const allowedHosts = HOSTS[target];
  if (!allowedHosts.includes(base.hostname)) {
    throw new Error(
      `NEXT_PUBLIC_URL host ${base.hostname} does not match --env ${target} (expected one of ${allowedHosts.join(", ")})`
    );
  }

  const stripeKey = env.STRIPE_SECRET_KEY;
  if (!stripeKey) throw new Error("STRIPE_SECRET_KEY is required");
  if (target === "staging" && !stripeKey.startsWith("sk_test_")) {
    throw new Error(
      "Refusing to check staging with a non-test Stripe key (expected sk_test_...)"
    );
  }
  if (target === "production" && !stripeKey.startsWith("sk_live_")) {
    throw new Error(
      "Refusing to check production with a non-live Stripe key (expected sk_live_...)"
    );
  }

  const paypalMode = (env.PAYPAL_MODE ?? "sandbox").toLowerCase();
  if (target === "staging" && paypalMode !== "sandbox") {
    throw new Error(
      `Refusing to check staging with PAYPAL_MODE=${paypalMode} (expected sandbox)`
    );
  }
  if (target === "production" && paypalMode !== "live") {
    throw new Error(
      `Refusing to check production with PAYPAL_MODE=${paypalMode} (expected live)`
    );
  }

  for (const key of ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"] as const) {
    if (!env[key]) throw new Error(`${key} is required`);
  }

  // Mirror `getWebhookId()` in packages/payments: the mode-specific id wins
  // over the legacy single id, so the script checks the same webhook the app
  // verifies signatures against.
  const modeSpecificWebhookId =
    paypalMode === "live"
      ? env.PAYPAL_WEBHOOK_ID_LIVE
      : env.PAYPAL_WEBHOOK_ID_SANDBOX;
  const paypalWebhookId = modeSpecificWebhookId || env.PAYPAL_WEBHOOK_ID;
  if (!paypalWebhookId) {
    throw new Error(
      `PAYPAL_WEBHOOK_ID_${paypalMode === "live" ? "LIVE" : "SANDBOX"} (or PAYPAL_WEBHOOK_ID) is required`
    );
  }

  const other: TargetEnvironment =
    target === "staging" ? "production" : "staging";
  const origin = base.origin;

  return {
    target,
    baseUrl: origin,
    expectedStripeUrl: `${origin}/api/webhooks/stripe`,
    expectedPayPalUrl: `${origin}/api/webhooks/paypal`,
    forbiddenHosts: HOSTS[other],
    stripeKey: stripeKey as string,
    paypalMode,
    paypalClientId: env.PAYPAL_CLIENT_ID as string,
    paypalClientSecret: env.PAYPAL_CLIENT_SECRET as string,
    paypalWebhookId,
  };
}

export type EndpointEvaluation = {
  ok: boolean;
  matchCount: number;
  foundUrls: string[];
  forbiddenUrls: string[];
  reason?: string;
};

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * Pure evaluation so the matching rules are testable without network access.
 * `endpoints` may include disabled rows; only enabled rows count as matches.
 *
 * `requiredId` pins the match to one provider object (the PayPal webhook id the
 * app verifies), so another webhook with the right URL cannot mask a
 * misconfigured id. Forbidden targets are matched by host, not full URL, so a
 * query string or extra path cannot sneak a production target past the check.
 */
export function evaluateEndpoints(
  endpoints: StripeEndpoint[],
  expectedUrl: string,
  forbiddenHosts: string[],
  options: { requiredId?: string } = {}
): EndpointEvaluation {
  const enabled = endpoints.filter((endpoint) => endpoint.status !== "disabled");
  const matches = enabled.filter(
    (endpoint) =>
      endpoint.url === expectedUrl &&
      (!options.requiredId || endpoint.id === options.requiredId)
  );
  const forbidden = enabled.filter((endpoint) => {
    const host = hostOf(endpoint.url);
    return host !== null && forbiddenHosts.includes(host);
  });

  if (matches.length === 0) {
    const required = options.requiredId
      ? enabled.find((endpoint) => endpoint.id === options.requiredId)
      : undefined;
    const reason = required
      ? `configured webhook ${options.requiredId} points at ${required.url}, not ${expectedUrl}`
      : options.requiredId
        ? `configured webhook ${options.requiredId} was not returned by the provider`
        : `no enabled endpoint points at ${expectedUrl}`;
    return {
      ok: false,
      matchCount: 0,
      foundUrls: enabled.map((endpoint) => endpoint.url),
      forbiddenUrls: forbidden.map((endpoint) => endpoint.url),
      reason,
    };
  }
  if (forbidden.length > 0) {
    return {
      ok: false,
      matchCount: matches.length,
      foundUrls: enabled.map((endpoint) => endpoint.url),
      forbiddenUrls: forbidden.map((endpoint) => endpoint.url),
      reason: `an enabled endpoint still points at the other environment: ${forbidden[0].url}`,
    };
  }
  return {
    ok: true,
    matchCount: matches.length,
    foundUrls: enabled.map((endpoint) => endpoint.url),
    forbiddenUrls: [],
  };
}

async function checkStripe(
  config: ReturnType<typeof buildTargetConfig>,
  fetchImpl: typeof fetch
): Promise<EndpointEvaluation> {
  const response = await fetchImpl(
    "https://api.stripe.com/v1/webhook_endpoints?limit=100",
    {
      headers: {
        Authorization: `Bearer ${config.stripeKey}`,
      },
    }
  );
  if (!response.ok) {
    throw new Error(`Stripe API returned HTTP ${response.status}`);
  }
  const body = (await response.json()) as { data?: StripeEndpoint[] };
  return evaluateEndpoints(
    body.data ?? [],
    config.expectedStripeUrl,
    config.forbiddenHosts
  );
}

async function checkPayPal(
  config: ReturnType<typeof buildTargetConfig>,
  fetchImpl: typeof fetch
): Promise<EndpointEvaluation> {
  const api = PAYPAL_API[config.paypalMode as "sandbox" | "live"];
  const auth = Buffer.from(
    `${config.paypalClientId}:${config.paypalClientSecret}`
  ).toString("base64");

  const tokenResponse = await fetchImpl(`${api}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!tokenResponse.ok) {
    throw new Error(`PayPal OAuth returned HTTP ${tokenResponse.status}`);
  }
  const tokenBody = (await tokenResponse.json()) as { access_token?: string };
  if (!tokenBody.access_token) {
    throw new Error("PayPal OAuth response did not include an access token");
  }

  // List every webhook on the app, not just the configured one: an old
  // production webhook left alongside the staging one must fail the check.
  const hookResponse = await fetchImpl(`${api}/v1/notifications/webhooks`, {
    headers: { Authorization: `Bearer ${tokenBody.access_token}` },
  });
  if (!hookResponse.ok) {
    throw new Error(`PayPal webhook list returned HTTP ${hookResponse.status}`);
  }
  const hookBody = (await hookResponse.json()) as {
    webhooks?: Array<{ id?: string; url?: string }>;
  };
  return evaluateEndpoints(
    (hookBody.webhooks ?? []).filter(
      (hook): hook is { id?: string; url: string } => Boolean(hook.url)
    ),
    config.expectedPayPalUrl,
    config.forbiddenHosts,
    { requiredId: config.paypalWebhookId }
  );
}

function report(
  provider: string,
  evaluation: EndpointEvaluation,
  expectedUrl: string
): boolean {
  if (evaluation.ok) {
    console.log(
      `[ok] ${provider}: ${evaluation.matchCount} enabled endpoint(s) point at ${expectedUrl}`
    );
    return true;
  }
  console.error(`[fail] ${provider}: ${evaluation.reason}`);
  if (evaluation.foundUrls.length > 0) {
    console.error("       endpoints found:");
    for (const url of evaluation.foundUrls) console.error(`       - ${url}`);
  }
  return false;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  let config: ReturnType<typeof buildTargetConfig>;
  try {
    const target = parseTarget(argv);
    config = buildTargetConfig(target, env);
  } catch (error) {
    console.error(`[error] ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  console.log(
    `[${config.target}] expected webhook origin ${config.baseUrl}`
  );

  const results: boolean[] = [];
  try {
    results.push(
      report(
        "Stripe",
        await checkStripe(config, fetchImpl),
        config.expectedStripeUrl
      )
    );
  } catch (error) {
    console.error(
      `[fail] Stripe: ${error instanceof Error ? error.message : String(error)}`
    );
    results.push(false);
  }

  try {
    results.push(
      report(
        "PayPal",
        await checkPayPal(config, fetchImpl),
        config.expectedPayPalUrl
      )
    );
  } catch (error) {
    console.error(
      `[fail] PayPal: ${error instanceof Error ? error.message : String(error)}`
    );
    results.push(false);
  }

  return results.every(Boolean) ? 0 : 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().then((code) => process.exit(code));
}
