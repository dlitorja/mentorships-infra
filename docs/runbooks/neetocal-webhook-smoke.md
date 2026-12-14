# NeetoCal webhook smoke test (HUC-209)

Use this after the NeetoCal P1 scaffold is deployed to **staging**. It verifies
signature handling, idempotency, and the disabled-route behavior without
creating or editing any session.

## Prerequisites

- Staging deployment with the P1 scaffold.
- `NEETOCAL_ENABLED=true` and `NEETOCAL_WEBHOOK_ENABLED=true` on staging for the
  enabled checks.
- `NEETOCAL_WEBHOOK_SECRET` set in the deployment. Copy it from the deployment
  environment into your shell; never paste it into a PR, issue, transcript, or
  committed file.
- Admin access to `/admin/neetocal` to inspect the ledger.

```bash
export NEETOCAL_WEBHOOK_URL=https://staging.mentorships.huckleberry.art/api/webhooks/neetocal
export NEETOCAL_WEBHOOK_SECRET=<COPY_FROM_VERCEL>
```

## 1. Valid delivery

```bash
node scripts/neetocal-webhook-smoke.mjs
```

Expected: `200`, `processed: true`, and a new row in `/admin/neetocal`.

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

P1 records deliveries only. Confirm:

- `/admin/neetocal` shows the event.
- The `sessions` table has no row with the smoke booking SID (`bk_smoke_*`).
- The existing session list/calendar views are unchanged.

Use the Convex dashboard or an admin query for the `sessions` check. The staged
`sessions.by_neetoBookingSid` index is not queried by this phase.

## 6. Cleanup

The ledger rows are intentionally retained for audit. Raw payloads are purged
30 days after receipt by the daily cron; the body hash remains for idempotency.
Do not delete the rows manually.
