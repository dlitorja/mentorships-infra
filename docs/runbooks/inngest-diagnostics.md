# Inngest diagnostics

**Purpose:** answer "is Inngest healthy, and if not, which layer is broken?"
when the A7 heartbeat monitor fires or a checkout/onboarding job stops.

Related: [`deploy-promotion.md`](./deploy-promotion.md) (Inngest URL-drift
failure mode), [`cron-inventory.md`](./cron-inventory.md) (expected schedules),
[`axiom-alerts-v2.md`](../axiom-alerts-v2.md) (monitors), and
`apps/platform/app/api/health/inngest/route.ts` (the health probe).

## 1. Signals

| Signal | Meaning |
| --- | --- |
| Axiom **A7 — Inngest cron heartbeats stopped** | No `cron.heartbeat` from any Inngest cron for 75 min. Everything below is "which layer". |
| `cron.heartbeat` rows in Axiom | The cron started. Emitted by `apps/platform/inngest/heartbeat.ts`; `message` is `cron.heartbeat:<cron>`, `context.cron` is the name, `context.runtime` is `inngest`. |
| `level == "error"` with `source` starting `inngest:` | A specific function failed. A1/A2 already threshold these. |
| `/api/health/inngest` | Compares the Inngest app's recorded sync URL with `INNGEST_SERVE_ORIGIN` / `NEXT_PUBLIC_URL`. 503 on host mismatch, failed sync, or missing URL. Requires `INNGEST_API_KEY`; without it returns `configured: false` (200). |
| Inngest dashboard → Apps → `mentorships-platform` | Latest sync time, URL, status, and function list. |

A7 is deliberately coarse: it fires when **all** Inngest crons go quiet, which
is the signature of an Inngest outage, a paused environment, or an app that is
no longer syncing — not of one bad job. One bad job still shows up as error
logs and (for checkout/refund) as a Tier 1 `opsAlert`.

## 2. Triage tree

1. **Is the app syncing?**
   ```bash
   curl -sS https://dev.mentorships.huckleberry.art/api/health/inngest | jq
   ```
   - `status: "unhealthy", error: "host_mismatch"` → the app URL points at a
     Preview deployment. This is the failure that ran live checkout with test
     keys. Fix `INNGEST_SERVE_ORIGIN` in **Production**, give Preview its own
     Inngest signing key (or remove the Preview integration), resync. See
     `deploy-promotion.md` → "Inngest Production app URL points at a Preview
     deployment".
   - `error: "sync_error"` → the last sync failed. Open the Inngest dashboard,
     read the sync error (usually a deploy that did not expose `/api/inngest`,
     or a build error in `apps/platform/inngest`).
   - `status: "not_configured"` → `INNGEST_API_KEY` is missing. The probe is
     blind; check the dashboard directly.
   - `status: "healthy"` → continue.

2. **Which crons are silent?** Query Axiom for the last heartbeat per cron:
   ```apl
   ['<AXIOM_DATASET>']
   | where event == "cron.heartbeat"
   | summarize last_seen = max(_time) by ['context.cron']
   | order by last_seen asc
   ```
   Compare against [`cron-inventory.md`](./cron-inventory.md):
   `kajabi-inbox-sync` (hourly), `onboarding-follow-ups` (hourly :15),
   `onboarding-questionnaire-reminders` (hourly), `admin-onboarding-stale-digest`
   (daily 09:00).

   - All crons silent + sync healthy → Inngest scheduler/outage or the
     environment is paused. Check status.inngest.com and the dashboard.
   - One cron silent → the function was deregistered or its trigger changed.
     Confirm the function is exported from `apps/platform/inngest/functions/`
     and registered in the serve handler; a sync after the deploy should list
     it.
   - Crons run but the job did nothing → the function body failed after the
     heartbeat; search `level == "error"` for that `source`.

3. **Did a deploy change the trigger?** Inngest v4 moved triggers into the
   `triggers: []` option and the two-argument `createFunction`. A function that
   still uses the v3 `{ event }` second argument fails to register under v4.
   Check the Inngest sync log for "invalid function" rather than guessing.

## 3. Useful APL

```apl
-- last 24h of Inngest cron heartbeats, newest first
['<AXIOM_DATASET>']
| where event == "cron.heartbeat"
| project _time, ['context.cron'], ['context.expectedEveryMinutes']
| order by _time desc
| limit 100

-- Inngest errors in the last hour
['<AXIOM_DATASET>']
| where _time > ago(1h)
| where level == "error"
| where source startswith "inngest:"
| summarize errors = count() by source, ['context.errorName']
| order by errors desc
```

## 4. What is intentionally not monitored

- **Per-cron silence** is not a separate Axiom monitor. A threshold monitor
  cannot see a missing group row, and adding one monitor per cron would burn
  the monitor budget for four daily/hourly jobs; A7 covers the systemic case
  and the per-cron query above is the diagnostic.
- **Inngest run output** stays in Inngest. Only heartbeats and
  `reportError`/`reportInfo` events reach Axiom.
- **Convex cron output** is still not in Axiom (Convex Professional log
  streaming). Do not write an Inngest monitor that assumes it is.

## 5. Status

- A7–A9 are defined in `scripts/axiom-monitors.mjs`; **not provisioned** —
  `AXIOM_TOKEN` / `AXIOM_DATASET` are not available in this environment.
- The `INNGEST_API_KEY` needed by `/api/health/inngest` is a Vercel secret and
  is not readable here.
- Nothing in this runbook changes Inngest config, schedules, or env vars.
