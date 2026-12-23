# Axiom alerts v2 — hybrid routing, derived from the repo

**Status:** draft, not yet provisioned.
**Derived from:** `main` at `7d4d34c4`, December 8 2026.
**Rule:** this document does not assume the missing Dec 6 v2 note. Everything below comes from the current code and configuration names. No alert webhook or Axiom credential value is reproduced here.
**Related (staging-only, default-off):** [`docs/runbooks/posthog-axiom-alerts.md`](runbooks/posthog-axiom-alerts.md) covers PostHog → Discord policy, low-severity digest, shared correlation, entity-ID guards, recurrence-check resolution, recipient cleanup, B2 scoped-env confirmation, and Axiom infra log/trace monitor definitions (I1–I3; not provisioned).

---

## 1. Inventory

### 1.1 Axiom ingest

The Next.js apps write structured events to Axiom via:

- `apps/platform/lib/observability.ts`
- `apps/marketing/lib/observability.ts`
- `apps/web/lib/observability.ts`

Configuration:

- `AXIOM_TOKEN`
- `AXIOM_DATASET`
- optional `AXIOM_INGEST_URL` / `AXIOM_URL` (defaults to `https://api.axiom.co`)

Endpoint: `POST {AXIOM_INGEST_URL|https://api.axiom.co}/v1/ingest/{AXIOM_DATASET}`.

The dataset is **per deployment** and is not hardcoded in the repo. The local and Vercel entries are marked sensitive, so the actual dataset name is not available without Axiom/Vercel secret access. Staging and production may use different datasets; use `<AXIOM_DATASET>` as the placeholder in every query below.

Event shape:

```json
{
  "_time": "ISO-8601 timestamp",
  "timestamp": "ISO-8601 timestamp",
  "level": "debug | info | warn | error",
  "source": "stable source string, e.g. webhooks/stripe",
  "message": "human-readable summary",
  "context": {
    "errorName": "...",
    "errorMessage": "...",
    "errorStack": "...",
    "…provider fields…": "..."
  }
}
```

`reportError` redacts keys matching token/secret/password/authorization/cookie/api-key/credential at every depth, truncates long values, and never throws. `reportInfo` emits `info`/`warn` without an error context.

**Not yet in Axiom:** Convex function logs, Convex cron output, Trigger.dev task logs, and Cloudflare Worker console logs. Convex alerts go to `opsAlerts` + Discord; Trigger.dev has its own run history; the edge Worker writes JSON to Cloudflare logs. Do not write Axiom monitors for those sources unless logging is added.

Work to close the Convex and Trigger.dev gap is scoped in
[`docs/runbooks/axiom-convex-trigger-logs.md`](runbooks/axiom-convex-trigger-logs.md).
Trigger.dev log export is implemented behind `AXIOM_TOKEN` / `AXIOM_DATASET` in the Trigger.dev
environment (inert until set). Convex log streaming requires the Convex Professional plan and is
blocked; see that runbook's Blockers section before writing any Convex-log monitor.

### 1.2 Ops Discord destination

Code reads **`ALERT_WEBHOOK_URL`** (a Discord incoming webhook). It is not hardcoded.

Referenced in:

- `apps/platform/lib/ops-alerts.ts` — app-side `sendOpsAlert()`, dedupe in Convex, Discord delivery.
- `convex/opsAlerts.ts` — Convex stuck-fulfilment cron.
- `convex/accessReviewNotices.ts` — access-review config alert.
- `convex/unlinkedBuyerDigest.ts` — unlinked-buyer digest.
- `apps/platform/lib/ratelimit.ts` — rate-limit disabled/fail-open alerts.
- `.env.example` — placeholder documentation only.

Configuration observed:

- Vercel project `mentorships-infra-platform`, staging custom environment: an `ALERT_WEBHOOK_URL` entry exists and is marked **sensitive**.
- The production Vercel environment and the Convex production/staging environment are not readable from this Sprite; the code requires the same variable there.
- The local `.env.local`, `apps/platform/.env.local`, and `.env.platform` do **not** contain `ALERT_WEBHOOK_URL`.
- No channel name is encoded in code. `environment-cutover.md` proposes `#platform-alerts` / `#platform-alerts-staging`, but that is a runbook proposal, not a configured value. Do not treat it as the live channel without checking Discord/Vercel.

The Webhook URL itself is a credential: never log or commit it. `sendOpsAlert` stores only a coarse delivery error (`http_<status>`, `timeout`, `network_error`).

### 1.3 Crons

Every scheduled job found in the repo:

**Convex (`convex/crons.ts`)**

| Job | Schedule | Notes |
|---|---|---|
| `run-first-contact-sla` | hourly | first-contact SLA |
| `send-grace-period-final-warning` | hourly | seat grace period |
| `check-seat-expiration` | hourly | seat expiry / release |
| `process-discord-action-queue` | 6h | Discord action catch-up |
| `process-pending-clerk-deletions` | 5m | Clerk deletions |
| `retry-pending-deletions` | hourly | stuck deletion retries |
| `audit-video-room-name-drift` | 6h | duplicate room names |
| `audit-recording-transfer-drift` | hourly | Daily → B2 transfers |
| `audit-recording-retention-drift` | hourly | B2 recording retention |
| `ops-stuck-fulfilment` | 10m | paid orders stuck >10m; gated by `OPS_STUCK_CRON_ENABLED` |
| `expire-inventory-holds` | 5m | unpaid order holds |
| `audit-inventory-drift` | 05:00 UTC daily | inventory vs ledger |
| `reconcile-resend-suppression-list` | 6h | Resend suppression sync |
| `backfill-suppression-dashboard-relevant` | 24h | suppression flag backfill |
| `fetch-resend-metrics` | 6h | email volume baseline |
| `hard-delete-expired-chat-files` | 24h | 30-day chat file retention |
| `cleanup-migrated-convex-storage-blobs` | 24h | post-migration storage cleanup |
| `cleanup-expired-workspace-b2-uploads` | 03:00 UTC daily | 18-month workspace retention |
| `cleanup-orphan-b2-objects` | 04:00 UTC Sunday | orphan B2 objects |
| `cleanup-expired-export-records` | hourly | 72h export artifacts |
| `backfill-video-editor-storage-counter` | hourly | storage counter |
| `unlinked-buyers-digest` | 24h | unclaimed guest packs |
| `send-access-review-notices` | 15m | access-review notices |

**Inngest (`apps/platform/inngest/functions/`)**

| Job | Schedule |
|---|---|
| `admin-onboarding-stale-digest` | `0 9 * * *` |
| `kajabi-inbox-sync` | `0 * * * *` |
| `onboarding-follow-ups` | `15 * * * *` |
| `onboarding-questionnaire-reminders` | `0 * * * *` |

**Trigger.dev (`src/trigger/`)**

| Task | Schedule |
|---|---|
| `convexDatabaseBackup` | `0 2 * * *` |
| `cleanupExportArtifacts` | `15 * * * *` |
| `cleanupExpiredOnboardingArtwork` | `45 3 * * *` |
| `reconcileRecordingsBucket` | `0 6 * * 0` |
| `sendRecordingRetentionWarnings` | `0 10 * * *` |
| `cleanupExpiredCallRecordings` | `0 5 * * *` |
| `sendSessionReminders` | `*/15 * * * *` |
| `cleanupExpiredStorage` | `0 3 * * *` |
| `deleteExpiredWorkspaceContent` | `0 4 * * *` |
| `sendWorkspaceRetentionWarnings` | `0 10 * * *` |

### 1.4 Fulfilment paths

| Path | Trigger | What can fail | Existing signal |
|---|---|---|---|
| Stripe checkout | `checkout.session.completed` webhook → Inngest `process-stripe-checkout` | order/payment/pack/seat/workspace creation, receipt email | `fulfilment.failed` critical; `email.purchase_confirmation.failed` warning |
| PayPal checkout | `paypal/payment.capture.completed` → Inngest `process-paypal-checkout` | same; amount mismatch/capture failure | `fulfilment.failed`; `paypal.capture.amount_mismatch`; `paypal.capture.failed` |
| Stuck fulfilment | Convex `ops-stuck-fulfilment` every 10m | paid order in `pending`/`fulfilling`/`failed` >10m | `fulfilment.stuck` critical, once/order/24h |
| Stripe refund | `stripe/charge.refunded` → Inngest `process-stripe-refund` | provider refund, close-out | `refund.failed` critical |
| PayPal refund | `paypal/payment.capture.refunded` → Inngest `process-paypal-refund` | provider refund, close-out | `refund.failed` critical |
| Refund receipt | refund notification path | Resend send/skip | `email.refund.failed` warning |
| Inventory holds | `expire-inventory-holds` every 5m | stale holds | inventory drift audit |
| Seat expiry | `check-seat-expiration` hourly | grace/release transitions | no dedicated alert |

### 1.5 Webhook handlers and failure modes

| Handler | Failure mode | Existing signal |
|---|---|---|
| `apps/platform/app/api/webhooks/stripe/route.ts` | invalid signature / wrong secret / wrong mode | `stripe.webhook.signature_invalid` warning, deduped; Stripe event processing errors flow through the checkout worker |
| `apps/platform/app/api/webhooks/paypal/route.ts` | invalid signature / wrong `PAYPAL_WEBHOOK_ID` / wrong mode | `paypal.webhook.signature_invalid` warning, deduped |
| PayPal capture route | capture failed or amount mismatch | `paypal.capture.failed`, `paypal.capture.amount_mismatch` critical |
| Edge Worker `apps/edge-functions/src/routes/webhooks/*` | Stripe/PayPal/Daily routes on `workers.dev` | console logs only; live PayPal uses the edge URL; not Axiom |
| Clerk webhook | user created/deleted sync | `reportError`/Inngest path, no dedicated alert |
| Kajabi marketing webhook | rate/UA anomalies, inbox sync auth | `email.kajabi_inbox.auth` warning; per-IP anomaly logs |

---

## 2. Routing model

| Tier | Route | Source of truth | Current state |
|---|---|---|---|
| **Tier 1 — immediate** | Discord `ALERT_WEBHOOK_URL` via `sendOpsAlert` or the Convex direct path | Convex `opsAlerts` row + Discord message | Already implemented in code; destination is configured in the staging Vercel env and required in prod/Convex |
| **Tier 2 — digest** | One Discord digest of warning-class events | `opsAlerts` table (durable), not Axiom | **Implemented.** Daily 09:00 America/Chicago, owner Dee, via `convex/tier2Digest.ts` |
| **Tier 3 — Axiom native** | Axiom monitor → Discord webhook (same ops destination) | Axiom logs | **Provisioned.** Six Threshold monitors on `mentorships-web-errors` (A1–A6) are attached to the `ops-discord` Discord notifier (`M4xrzemJqn90Vk72qP`) |

Tier 1/2 events are emitted by code and are not duplicated into Axiom. Do not write Axiom queries that claim to see `opsAlerts`; Axiom cannot query Convex tables.

---

## 3. Tier 1 — immediate Discord

These are existing code paths. Each row lists the code event, the Axiom backstop query where Axiom has the underlying log, and the destination.

| ID | Event | Severity | Code source | Axiom backstop query / threshold | Covers |
|---|---|---|---|---|---|
| T1-1 | `fulfilment.failed` | critical | `inngest:process-stripe-checkout`, `inngest:process-paypal-checkout` | `['<AXIOM_DATASET>'] \| where _time > ago(15m) \| where source startswith "inngest:process-" and level == "error" \| summarize n=count() by source \| where n >= 1` | paid order cannot be fulfilled after retries |
| T1-2 | `fulfilment.stuck` | critical | `convex:stuck-fulfilment-cron` (Convex does not ship to Axiom) | **No Axiom query**; durable `opsAlerts` + Discord only | paid order stuck >10m |
| T1-3 | `refund.failed` | critical | `inngest:process-stripe-refund`, `inngest:process-paypal-refund` | `['<AXIOM_DATASET>'] \| where _time > ago(15m) \| where source startswith "inngest:process-" and level == "error" \| summarize n=count() by source \| where n >= 1` | refund worker exhausted retries |
| T1-4 | `paypal.capture.failed` / `paypal.capture.amount_mismatch` | critical | `checkout/paypal/capture` | `['<AXIOM_DATASET>'] \| where _time > ago(15m) \| where source == "checkout/paypal/capture" and level == "error" \| summarize n=count() \| where n >= 1` | PayPal capture failed or amount differs from order |
| T1-5 | `ratelimit.disabled` | critical | `ratelimit.middleware` | `['<AXIOM_DATASET>'] \| where _time > ago(15m) \| where source == "ratelimit.middleware" and message has "disabled" \| summarize n=count() \| where n >= 1` | Redis missing; limiter off |
| T1-6 | `stripe.webhook.signature_invalid` / `paypal.webhook.signature_invalid` | warning, immediate | `webhooks/stripe`, `webhooks/paypal` | `['<AXIOM_DATASET>'] \| where _time > ago(10m) \| where source in ("webhooks/stripe","webhooks/paypal") and message has "signature" \| summarize n=count() by source \| where n >= 3` | wrong secret/mode or forged deliveries |

Destination: `ALERT_WEBHOOK_URL`. No channel name is in code.

---

## 4. Tier 2 — Discord digest (daily, 09:00 America/Chicago)

Digest source should be the **Convex `opsAlerts` table**, because these warnings are recorded before Discord delivery and survive a failed webhook. Axiom logs are not the source of truth for them.

Digest candidates (all existing code events):

| ID | Event | Severity | Source | Why digest, not page |
|---|---|---|---|---|
| T2-1 | `email.purchase_confirmation.failed` | warning | Stripe/PayPal checkout workers | fulfilment already succeeded; receipt can be resent |
| T2-2 | `email.refund.failed` | warning | refund notification | refund is recorded; receipt can be resent |
| T2-3 | `email.kajabi_inbox.auth` | warning | `inngest:kajabi-inbox-sync` | receiving key needs replacing; no customer impact until new purchases |
| T2-4 | `email.access_review.config` | warning | `convex:access-review-notices` | email config drift; notices paused |
| T2-5 | `ratelimit.fail_open` | warning | `ratelimit.middleware` | degraded protection, not an outage |
| T2-6 | `onboarding.unlinked_buyers` | warning | `convex:unlinked-buyers-digest` | daily operational follow-up |

Digest shape:

```
Last 24h ops alerts (unresolved)
Tier 2 warnings: <count>
- event: count, oldest, newest, last delivered/error
Tier 1 counts for context: <count> (already paged immediately)
```

**Decided:** daily at 09:00 America/Chicago, owner Dee. Tier 1 events are not repeated in the digest — they page immediately; the digest only carries the unresolved count for context. Implemented in `convex/tier2Digest.ts` and scheduled by the `tier2-digest` entry in `convex/crons.ts`:

- Convex crons are UTC-only, so the cron is hourly and the action gates on the 09:00 America/Chicago hour. That keeps 09:00 local across the DST transition instead of drifting an hour twice a year.
- The digest reads unresolved `warning` rows from `opsAlerts` in the last 24h, plus the unresolved `critical` count for context. Any warning event in the window is included, not just the six above, so new non-Axiom `opsAlerts` signals appear without a code change.
- Delivery uses the same `ALERT_WEBHOOK_URL` Discord path as Tier 1. A `tier2.digest:<local-day>` dedupe key makes a second run in the same day a no-op, and `allowed_mentions.parse: []` keeps the digest mention-free (no Discord user id for the owner is established in the repo).
- A complete scan with no unresolved Tier 2 warnings posts nothing. If the 24h scan hits its row bound, the digest still posts and marks counts as a lower bound, because unresolved warnings may be outside the scanned slice. `TIER2_DIGEST_ENABLED=false` in the Convex environment disables the cron without a code change.

---

## 5. Tier 3 — Axiom native monitors (provisioned)

These monitors cover **Axiom-ingested app/Inngest logs only**. They are not a substitute for Tier 1 code/Convex alerts, and they cannot see Convex or Trigger.dev cron output.

All queries use `<AXIOM_DATASET>`; replace with the actual dataset for the deployment.

### A1 — App error spike by source

```aql
['<AXIOM_DATASET>']
| where _time > ago(5m)
| where level == "error"
| summarize errors = count() by source
| where errors >= 10
```

- Threshold: any source ≥10 errors in 5 minutes.
- Covers: a broken route, provider outage, or new exception burst in platform/marketing/web.
- Route: Axiom native → Discord `ALERT_WEBHOOK_URL`.

### A2 — Checkout/fulfilment error cluster

```aql
['<AXIOM_DATASET>']
| where _time > ago(10m)
| where level == "error"
| where source startswith "inngest:process-"
| summarize errors = count() by source
| where errors >= 3
```

- Threshold: ≥3 errors per source in 10 minutes.
- Covers: Stripe/PayPal checkout and refund workers failing repeatedly before the per-order Tier 1 alert fires.

### A3 — Webhook signature anomaly

```aql
['<AXIOM_DATASET>']
| where _time > ago(5m)
| where source in ("webhooks/stripe", "webhooks/paypal")
| where message has "signature"
| summarize attempts = count() by source
| where attempts >= 5
```

- Threshold: ≥5 signature failures per provider in 5 minutes.
- Covers: forged traffic or a secret/mode rotation that broke a provider.

### A4 — PayPal capture failure/amount mismatch

```aql
['<AXIOM_DATASET>']
| where _time > ago(10m)
| where source == "checkout/paypal/capture"
| where level in ("error", "warn")
| summarize failures = count()
| where failures >= 2
```

- Threshold: ≥2 in 10 minutes.
- Covers: capture or amount-verification regressions not caught by one-off delivery.

### A5 — Rate-limit degradation volume

```aql
['<AXIOM_DATASET>']
| where _time > ago(10m)
| where source == "ratelimit.middleware"
| where message has "Rate limit" or message has "disabled"
| summarize events = count()
| where events >= 3
```

- Threshold: ≥3 in 10 minutes.
- Covers: Redis/auth failure or limiter misconfiguration affecting multiple policies.

### A6 — Global error-rate guard

```aql
['<AXIOM_DATASET>']
| where _time > ago(15m)
| where level == "error"
| summarize errors = count()
| where errors >= 25
```

- Threshold: ≥25 errors in 15 minutes across all sources.
- Covers: broad outages that do not cluster cleanly under one source.

### Cron coverage gap

There is **no Axiom heartbeat** for Convex crons, Inngest crons, or Trigger.dev schedules. Convex cron failures are covered by Tier 1 where the job emits an `opsAlert` (notably `fulfilment.stuck`); most Convex crons only write to the Convex dashboard. Trigger.dev has its own run history. A true “cron did not run” monitor requires adding a heartbeat log or task-status query first; do not create an Axiom monitor that assumes one exists.

Trigger.dev task logs (including scheduled runs) can be exported to the same datasets through the
OTLP log exporter described in `docs/runbooks/axiom-convex-trigger-logs.md`; that is diagnosis, not
a heartbeat, and it is inert until the Trigger.dev environment holds `AXIOM_TOKEN` and
`AXIOM_DATASET`. Convex function logs remain unavailable until the deployment is on the
Professional plan and an Axiom log stream is configured.

---

## 6. Provisioning status

- **Discord:** already wired in code through `sendOpsAlert` / Convex direct delivery. No new code path is required for Tier 1. The destination is `ALERT_WEBHOOK_URL`; verify the production and Convex entries in their dashboards before relying on it.
- **Tier 2:** implemented in `convex/tier2Digest.ts` + the `tier2-digest` cron; owner Dee. Delivery is the Tier 1 `ALERT_WEBHOOK_URL` path.
- **Tier 3:** provisioned. Six Threshold monitors exist on `mentorships-web-errors` (A1–A6), and all six list the `ops-discord` Discord notifier (`M4xrzemJqn90Vk72qP`) in `notifierIds`. The notifier was created and tested in the Axiom UI, then attached through `PUT /v2/monitors/{id}`.
  - Monitor read/write and dataset read/query come from the `AXIOM_TOKEN` secret. That token is still denied notifier operations (`GET`/`POST /v2/notifiers` → `403`), so future notifier create/list work needs the Axiom UI or a token with notifier permissions. Never commit the token or the Discord webhook URL.

## 7. Decisions still needed

1. **Digest cadence:** hourly, daily, or weekdays-only; UTC time; whether Tier 1 counts appear in the digest.
2. **Alert owner/on-call:** who acknowledges Tier 1 and who owns the Tier 2 digest; whether a Discord role should be pinged (current code deliberately sends no mentions).
3. **Channel:** confirm the existing `ALERT_WEBHOOK_URL` target channel and whether staging and production share it.
4. **Axiom access:** dataset names + API token with monitor permissions.
5. **Cron heartbeat:** decide whether to add heartbeat logs for Convex/Trigger crons before promising Tier 3 cron monitors. Trigger.dev log export is implemented but blocked on the Axiom token in its environment; Convex log streaming is blocked on the Convex plan (`docs/runbooks/axiom-convex-trigger-logs.md`).

---

## 8. Remaining work: Inngest diagnostics and new-value monitors (A7–A9)

A1–A6 are live and must not be re-provisioned. The remaining gaps are the
"silent" cases A1–A6 cannot see: **no data at all** (the job stopped running)
and **a new value** (a new producer or exception class that no existing
threshold names).

Definitions live in `scripts/axiom-monitors.mjs`. The script is idempotent: it
lists monitors and skips any exact-name match, so running it does not update
or duplicate A1–A6.

```bash
AXIOM_TOKEN=... AXIOM_DATASET=... node scripts/axiom-monitors.mjs          # dry run
AXIOM_TOKEN=... AXIOM_DATASET=... node scripts/axiom-monitors.mjs --apply
```

| ID | Name | Type | Query / rule | Frequency / range |
| --- | --- | --- | --- | --- |
| A7 | Inngest cron heartbeats stopped | Threshold `Below 1` | `where event == "cron.heartbeat" and context.runtime == "inngest" \| summarize heartbeats = count()` | every 60m, range 75m |
| A8 | New log source value | NewValues | `where isnotempty(source) \| project source`, `trackedValue: source` | every 30m, 30-day lookback/backfill |
| A9 | New error type value | NewValues | `where level == "error" \| project error_name = tostring(context.errorName)`, `trackedValue: error_name` | every 30m, 30-day lookback/backfill |

Why A7 is one monitor and not four: an event-dataset `count()` with no matching
events returns `0`, so `Below 1` is a true silence check. A `group by cron`
query drops the row for a silent cron, and a threshold cannot compare a row that
does not exist. Per-cron triage is a query, documented in
[`runbooks/inngest-diagnostics.md`](runbooks/inngest-diagnostics.md), not a
monitor per job.

A8/A9 are the "new value" class: they answer "what changed?" rather than "how
many?". A8 catches a renamed/added ingest source that would bypass the
source-scoped A1–A6 queries. A9 catches a first-seen `context.errorName` before
it accumulates enough volume to cross A1/A6.

**Status:** not provisioned. `AXIOM_TOKEN` and `AXIOM_DATASET` are not
available in the agent environment, so only the definitions and the idempotent
script are committed. The existing notifier id (`M4xrzemJqn90Vk72qP`) is the
default; override with `AXIOM_NOTIFIER_ID` if the notifier is recreated.
