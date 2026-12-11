#!/usr/bin/env node
/**
 * Create a Cloudflare Workers error notification policy for the edge Worker.
 *
 * Why: the edge Worker (`apps/edge-functions`) serves the Stripe/PayPal/Daily
 * webhooks and shared share-link downloads. When it throws, the only signal is
 * a `console.error` in Cloudflare's log viewer — nobody is paged, and the
 * failure surfaces to users as a failed webhook (silent lost purchase) or a
 * broken download. Cloudflare's "Workers Observability" alert fires on the
 * Worker error rate and can deliver to the same ops Discord webhook the rest
 * of the platform uses.
 *
 * This script is idempotent and never modifies an existing policy:
 *   - it looks for a policy with the exact name below and stops if found;
 *   - it reuses an existing `ops-discord` webhook destination.
 *
 * Design notes:
 *   - Default is a dry run. Pass `--apply` to create the destination/policy.
 *   - `workers_observability_alert` is the account-level alert type that covers
 *     Worker errors. Zone-level HTTP traffic alerts (`http_alert_edge_error`)
 *     are Enterprise-only and do not apply to this account.
 *   - Delivery: the Discord webhook URL from `ALERT_WEBHOOK_URL` (the same
 *     value `sendOpsAlert` uses) when present, otherwise `CF_ALERT_EMAIL`.
 *     Neither value is ever printed.
 *   - The token needs **Notifications Write** (and usually Observability
 *     Write). A read-only token can still run the dry run.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... \
 *   ALERT_WEBHOOK_URL=... node scripts/cloudflare-worker-alerts.mjs
 *
 *   ... --apply   # actually create
 */

const API = "https://api.cloudflare.com/client/v4";
const POLICY_NAME = "Workers errors — mentorships-edge-functions";
const WEBHOOK_NAME = "ops-discord";
const ALERT_TYPE = "workers_observability_alert";

const token = process.env.CLOUDFLARE_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const alertWebhookUrl = process.env.ALERT_WEBHOOK_URL;
const alertEmail = process.env.CF_ALERT_EMAIL;
const apply = process.argv.includes("--apply");

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

if (!token) fail("CLOUDFLARE_API_TOKEN is not set");
if (!accountId) fail("CLOUDFLARE_ACCOUNT_ID is not set");
if (!alertWebhookUrl && !alertEmail) {
  fail(
    "Set ALERT_WEBHOOK_URL (Discord, preferred) or CF_ALERT_EMAIL so the alert has a destination",
  );
}

async function cf(path, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.success === false) {
    const detail = body.errors?.map((e) => e.message).join("; ") || response.status;
    throw new Error(`${init.method ?? "GET"} ${path} failed: ${detail}`);
  }
  return body.result;
}

function log(step, detail) {
  console.log(`${apply ? "•" : "○"} ${step}${detail ? `: ${detail}` : ""}`);
}

async function main() {
  console.log(
    `Cloudflare Workers alert provisioning (${apply ? "APPLY" : "DRY RUN"})`,
  );

  const available = await cf(
    `/accounts/${accountId}/alerting/v3/available_alerts`,
  );
  const types = Array.isArray(available)
    ? available
    : Array.isArray(available?.alerts)
      ? available.alerts
      : [];
  const supported = types.some(
    (entry) => (entry.type ?? entry.alert_type) === ALERT_TYPE,
  );
  if (!supported) {
    fail(
      `This account/plan does not expose "${ALERT_TYPE}". ` +
        "Workers Observability alerts require Workers Logs; enable observability " +
        "on the Worker and confirm the plan in the Cloudflare dashboard. " +
        "See docs/runbooks/cloudflare-worker-alerts.md.",
    );
  }
  log("alert type available", ALERT_TYPE);

  // 1. Reuse or create the Discord webhook destination.
  const destinations = await cf(
    `/accounts/${accountId}/alerting/v3/destinations/webhooks`,
  );
  let webhookId = (destinations ?? []).find(
    (entry) => entry.name === WEBHOOK_NAME,
  )?.id;

  if (webhookId) {
    log("webhook destination exists", `${WEBHOOK_NAME} (${webhookId})`);
  } else if (alertWebhookUrl) {
    if (apply) {
      const created = await cf(
        `/accounts/${accountId}/alerting/v3/destinations/webhooks`,
        {
          method: "POST",
          body: JSON.stringify({ name: WEBHOOK_NAME, url: alertWebhookUrl }),
        },
      );
      webhookId = created?.id;
      log("webhook destination created", `${WEBHOOK_NAME} (${webhookId})`);
    } else {
      log("would create webhook destination", WEBHOOK_NAME);
    }
  }

  // 2. Never touch an existing policy with the same name.
  const policies = await cf(`/accounts/${accountId}/alerting/v3/policies`);
  const existing = (policies ?? []).find((entry) => entry.name === POLICY_NAME);
  if (existing) {
    log("policy already exists — left untouched", `${existing.id}`);
    return;
  }

  // A dry-run has no webhook id yet when the destination would be created, so
  // decide the delivery mechanism from the configuration as well as the state.
  const mechanisms = {};
  if (webhookId || alertWebhookUrl) {
    mechanisms.webhooks = [{ id: webhookId ?? "<created-on-apply>" }];
  } else if (alertEmail) {
    mechanisms.email = [{ id: alertEmail }];
  }

  const policy = {
    name: POLICY_NAME,
    description:
      "Paged when the mentorships-edge-functions Worker exceeds its error " +
      "threshold. Covers Stripe/PayPal/Daily webhooks and share downloads.",
    alert_type: ALERT_TYPE,
    enabled: true,
    alert_interval: "30m",
    mechanisms,
  };

  if (!apply) {
    log("would create policy", `${POLICY_NAME} via ${Object.keys(mechanisms).join("+")}`);
    return;
  }

  const created = await cf(`/accounts/${accountId}/alerting/v3/policies`, {
    method: "POST",
    body: JSON.stringify(policy),
  });
  log("policy created", `${POLICY_NAME} (${created?.id})`);
}

main().catch((error) => fail(error.message));
