# Cloudflare Workers alerts

**Goal:** page someone when the edge Worker starts throwing, before a failed
webhook or share download becomes a support ticket.

Related: [`cloudflare-dns-cdn-waf-cutover.md`](./cloudflare-dns-cdn-waf-cutover.md)
(zone/CDN/WAF context), `apps/edge-functions/wrangler.jsonc` (Worker config).

## 1. What the Worker covers

`apps/edge-functions` is the only Cloudflare Worker in this repo. It serves:

| Route | Used by |
| --- | --- |
| `POST /webhooks/stripe` | Stripe checkout/refund events |
| `POST /webhooks/paypal` (+ `/sandbox`) | PayPal capture/refund events |
| `POST /webhooks/daily` | Daily recording-ready events |
| `POST /shared/:token` | share-link downloads (Drive) |
| `POST /internal/cache/invalidate`, `/internal/shares/:token/revoke` | cache/session cleanup |
| `GET /health` | Worker health |

A Worker exception here is **silent** to the rest of the stack: the Vercel app
only sees the provider retry later, and `sendOpsAlert` never runs because the
code that would send it did not execute. That is the gap this alert closes.

Sign-in and most Drive/upload routes are served by Vercel (`apps/platform`,
`apps/huckleberry-drive`), not the Worker. Their coverage is the Vercel
observability/alerts path, plus the platform `/api/health/*` endpoints. A
zone-level Cloudflare HTTP error alert (`http_alert_edge_error`) would cover
the proxied hostnames, but it is **Enterprise-only**; do not plan around it on
this account.

## 2. Two ways to create the alert

### A. Script (preferred, repeatable)

`scripts/cloudflare-worker-alerts.mjs` creates one account notification policy
of type `workers_observability_alert`, delivered to the existing ops Discord
webhook. It is idempotent: a policy with the same name is left untouched, so
re-running cannot duplicate or re-provision it.

```bash
export CLOUDFLARE_API_TOKEN='<token with Notifications Write>'
export CLOUDFLARE_ACCOUNT_ID='<account id>'
export ALERT_WEBHOOK_URL='<discord webhook>'   # same value sendOpsAlert uses

node scripts/cloudflare-worker-alerts.mjs          # dry run: read-only
node scripts/cloudflare-worker-alerts.mjs --apply  # create if missing
```

- Dry run performs only `GET` requests and prints what it would create.
- `--apply` creates the `ops-discord` webhook destination if absent, then the
  policy. It never edits or deletes an existing policy.
- If the account/plan does not expose `workers_observability_alert`, the script
  exits non-zero with the fallback instructions rather than creating a policy
  that cannot fire.
- The token and webhook URL are read from the environment and never logged.

### B. Dashboard (fallback)

Workers & Pages → `mentorships-edge-functions` → **Observability** →
**Notifications** (may read "Alerts") → create a **Worker script error rate**
alert. Recommended threshold: **≥ 1% errors over a 15-minute window**, with a
30-minute re-alert interval, delivered to the ops Discord webhook. This is the
same signal as the account policy; use it if the API token is not available or
the account UI path is the only one exposed.

There is also a per-Worker request-count and CPU-time alert available in the
same UI. They are useful for quota/regression detection but are not required
for this item; do not add them without an owner deciding the thresholds.

## 3. Workers Logs must be on

The alert evaluates Worker errors recorded by Workers Logs. This repo pins the
Worker config explicitly so a previously created Worker cannot drift to
logs-off:

```jsonc
// apps/edge-functions/wrangler.jsonc
"observability": { "enabled": true }
```

- This is a config change; it takes effect on the next `wrangler deploy` of the
  Worker, not on merge.
- Workers Logs has a free-tier event allowance. The Worker is low-volume
  (webhooks + share downloads), so this is not expected to add cost; confirm in
  the Cloudflare plan before enabling in an account with a tight cap.
- Logs retention is short. The alert is the durable signal; use Logs only to
  diagnose after the page.

## 4. Verification

1. Dry run prints `alert type available: workers_observability_alert`.
2. After `--apply`, `GET /accounts/{id}/alerting/v3/policies` lists
   `Workers errors — mentorships-edge-functions` with `enabled: true` and one
   webhook mechanism.
3. Send a test notification from the Cloudflare dashboard (the policy's
   **Test** action) and confirm it lands in the ops Discord channel. The test
   proves delivery, not trigger logic.
4. After the next Worker deploy, confirm the `observability` block is active in
   the Worker's Observability tab. A deliberate 500 in production is **not** an
   acceptable test.

## 5. Rollback

Disable the policy in the dashboard, or:

```bash
curl -X PUT "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/alerting/v3/policies/<policy-id>" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"enabled": false}'
```

Deleting is not necessary to silence it. If the policy keeps false-positiving,
raise the threshold/window in the dashboard rather than removing the alert.

## 6. Status

- Script + config committed; **not provisioned in this session** — no
  `CLOUDFLARE_API_TOKEN` or account id is available in the environment.
- The Worker deploy also needs Cloudflare credentials, so the observability
  block is committed but not yet live.
- Next step for the operator: run the dry run, then `--apply`, then the
  dashboard test.
