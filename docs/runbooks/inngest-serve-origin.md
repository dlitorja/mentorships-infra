# Inngest serve origin (avoid dead-deployment URLs)

## Symptom

Inngest shows the app as Active and synced, but every run fails immediately with:

```
Your server returned HTTP 404 before the SDK responded
```

and the Vercel response body is `DEPLOYMENT_NOT_FOUND`. Functions may show
`100% failure` while `mentorships-platform` still lists a deployment URL that
no longer exists.

## Root cause

The Vercel ↔ Inngest integration builds the synced app URL from
`INNGEST_SERVE_ORIGIN` + `/api/inngest`. If that env var holds an **ephemeral
deployment URL** (for example `https://mentorships-infra-platform-p4fszvush.vercel.app`,
set once on May 28), every later deployment is invisible to Inngest. Redeploys
and re-syncs do not fix it — the origin itself is stale.

## Required production values (Vercel project `mentorships-infra-platform`)

| Variable | Value | Notes |
| --- | --- | --- |
| `INNGEST_SERVE_ORIGIN` | `https://dev.mentorships.huckleberry.art` | The stable production domain. **Never** a `*.vercel.app` deployment URL. |
| `INNGEST_SERVE_URL` | unset, or `https://dev.mentorships.huckleberry.art` | Legacy/manual variable. The Inngest SDK (v4) only reads `INNGEST_SERVE_ORIGIN` / `INNGEST_SERVE_HOST`, so a stale value here is inert but misleading — remove it or point it at the same stable domain. |
| `INNGEST_SIGNING_KEY`, `INNGEST_EVENT_KEY`, `INNGEST_APP_ID` | unchanged | Present in Production and Preview. |

`INNGEST_SERVE_URL` was last updated 2026-05-28 and still points at
`mentorships-infra-platform-4xvdqro03.vercel.app`. It does not affect routing;
fix it anyway so the next person does not chase it.

## Fix procedure

1. Vercel → `mentorships-infra-platform` → Settings → Environment Variables →
   edit `INNGEST_SERVE_ORIGIN` (Production) to the stable domain.
2. Redeploy from `main` so the new env is picked up.
3. Inngest → Apps → `mentorships-platform`: the synced URL should flip to
   `https://dev.mentorships.huckleberry.art/api/inngest` automatically. If it
   does not, re-sync once.
4. Rerun the failed runs, or use Admin → Orders → the stuck order →
   **Re-send fulfilment**.

## Verifying

- The next run completes instead of failing at invocation.
- Admin → Orders shows the order `paid` (or `fulfilment_not_started` with a
  message if the worker itself failed after invocation — that is a different
  failure and the message says so).
- Inngest → Apps shows a successful sync from the stable domain.

## Why this is a trap

The integration writes an ephemeral deployment URL the first time it is
configured. That URL is deleted on the next production deploy. Prefer the stable
custom domain for `INNGEST_SERVE_ORIGIN` from the start; it survives deploys and
previews.
