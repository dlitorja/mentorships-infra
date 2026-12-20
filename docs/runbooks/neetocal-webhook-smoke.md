# NeetoCal webhook smoke test (HUC-209)

Use this after the NeetoCal P1 scaffold is deployed to **staging**. It verifies
signature handling, idempotency, and the disabled-route behavior without
creating or editing any session.

## Hosts

- **Canonical staging host:** `https://staging.mentorships.huckleberry.art`
  (Vercel custom environment `staging`, bound to branch `staging`).
- **Canonical staging webhook URL:**
  `https://staging.mentorships.huckleberry.art/api/webhooks/neetocal`
- **Staging health:** `https://staging.mentorships.huckleberry.art/api/health/neetocal`
- **Production** is `https://mentorships.huckleberry.art`. `dev.mentorships.huckleberry.art`
  is a permanent 301 redirect to the production apex; do not use `dev.` for
  webhooks or health checks.
- Do not configure NeetoCal against a per-deployment `*.vercel.app` preview
  URL; preview hosts are not the canonical staging endpoint.

## Prerequisites

- Staging deployment with the P1 scaffold.
- Staging-only env names: `NEETOCAL_SUBDOMAIN`, `NEETOCAL_API_KEY`
  (workspace API key, type `General`), `NEETOCAL_WEBHOOK_SECRET`,
  `NEETOCAL_TEMPLATE_ID`, `NEETOCAL_ENABLED=true`, `NEETOCAL_WEBHOOK_ENABLED=true`.
  Keep all of these unset in production.
- NeetoCal webhook configured for the staging URL above. The handler has no
  event allowlist and records every event; enable the available booking events
  (at minimum the P0 target set: confirmed, rescheduled, cancelled, no-show,
  meeting ended, outcome changed, payment/refund).
- `NEETOCAL_WEBHOOK_SECRET` set in the deployment. Copy it from the deployment
  environment into your shell; never paste it into a PR, issue, transcript, or
  committed file.
- Admin access to `/admin/neetocal` to inspect the ledger.

```bash
export NEETOCAL_WEBHOOK_URL=https://staging.mentorships.huckleberry.art/api/webhooks/neetocal
export NEETOCAL_WEBHOOK_SECRET=<COPY_FROM_STAGING_VERCEL>
```

The script defaults to the canonical staging URL and refuses the production
apex/`dev.` hosts; `NEETOCAL_WEBHOOK_URL` is only an override for a
non-production preview or local host.

## 1. Valid delivery

```bash
node scripts/neetocal-webhook-smoke.mjs
```

Expected: `200`, `status: "quarantined"`, `quarantineReasonCode: "unknown_booking_sid"`,
and a new row in `/admin/neetocal`. The smoke SID is intentionally unmapped, so
the N2-A guardrail quarantines it instead of creating a session.

## 2. Duplicate delivery

```bash
node scripts/neetocal-webhook-smoke.mjs --duplicate
```

Expected: first `200` processed; second `200` with `duplicate: true`; still one
ledger row.

## 3. Bad signature

```bash
node scripts/neetocal-webhook-smoke.mjs --reject
```

Expected: `401`, no new ledger row.

## 4. Disabled route

Turn the kill switches off on staging (or use a preview with them off), then:

```bash
node scripts/neetocal-webhook-smoke.mjs --disabled
```

Expected: `200` with `ignored: "neetocal_disabled"` and no ledger row.

## 5. No session writes

The guardrail never creates sessions or bookings. Confirm:

- `/admin/neetocal` shows the event as `quarantined` with reason
  `unknown_booking_sid` (unless an existing session already owns that SID).
- The `sessions` table has no row with the smoke booking SID (`bk_smoke_*`).
- The existing session list/calendar views are unchanged.
- Admin requeue only returns quarantined/failed rows to `received`; manual map
  requires an existing session ID + reason and is audited (never auto-import).

Use the Convex dashboard or an admin query for the `sessions` check.

## 6. Cleanup

The ledger rows are intentionally retained for audit. Raw payloads are purged
30 days after receipt by the daily cron; the body hash remains for idempotency.
Do not delete the rows manually.
