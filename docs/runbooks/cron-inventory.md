# Cron inventory

Snapshot 2026-12-05. Baseline from the Inngest org (`dlitorja`, Hobby 50K cap):
4,598 executions Dec 1–5 (9.2% of the monthly cap); ~95% came from two crons.
The goal is to keep only what the platform needs.

## Changes in this pass

| Job | From | To | Why |
| --- | --- | --- | --- |
| `kajabi-inbox-sync` (Inngest) | every 5 min | every 30 min | The inbox path ends in an admin approve click, so 30-min latency is invisible. Saves ~7.2K executions/month. |
| `ops-stuck-fulfilment` (Inngest) | every 10 min | **moved to Convex**, gated `OPS_STUCK_CRON_ENABLED` | Removes ~4.3K Inngest executions/month. Convex runs the same W4 attention query + 24h `opsAlerts` dedupe. Keep the Inngest cron for a 24h shadow, then remove it. |
| `unlinked-buyers-digest` (new, W5b) | daily (Convex) | gated `UNLINKED_BUYERS_DIGEST_ENABLED` | Count-only Discord nudge for buyers whose packs are still under `email:<address>`. The Admin panel is the list; no addresses go to Discord. |
| `send-access-review-notices` (W1c) | 15 min (Convex) | sender config in **Convex** env | One notice per past-review pack. Inert without `RESEND_API_KEY` + `EMAIL_FROM_TRANSACTIONAL`/`EMAIL_FROM`; raises `email.access_review.config` once/day and `/api/health/email` reports the config (503 on drift). |

Check `convex/crons.ts` and `apps/platform/inngest/functions/ops-stuck-fulfilment.ts`; the Convex scanner is `convex/opsAlerts.ts:runStuckFulfilmentAlert`. It needs `ALERT_WEBHOOK_URL` in the **Convex** environment. The W5b digest (`convex/unlinkedBuyerDigest.ts`) uses the same webhook and is inert until both `UNLINKED_BUYERS_DIGEST_ENABLED=true` and `ALERT_WEBHOOK_URL` are set in Convex.

## Inngest (`apps/platform`)

19 functions total; 5 are cron-triggered:

| Cron | Interval | Purpose | Recommendation |
| --- | --- | --- | --- |
| `kajabi-inbox-sync` | 30 min | Poll Resend for Kajabi purchase emails; admin approves. Reads `RESEND_RECEIVING_API_KEY` from the **Vercel** server env (the Inngest function runs there), not the Convex env; Resend has no read-only receiving scope, so it is a Full-access key. | Keep (slowed) |
| `onboarding-follow-ups` | hourly at :15 | 48h/5d student nudges, 7d admin check-in, 3d instructor review | Keep |
| `onboarding-questionnaire-reminders` | hourly | Reminder for an unsubmitted questionnaire | Keep |
| `admin-onboarding-stale-digest` | daily 09:00 | Stale invite digest | Keep |
| `ops-stuck-fulfilment` | 10 min | Paid-but-unfinished order alerts | **Move to Convex** (gated), then remove |

The other 14 are event-driven (checkout/refund/onboarding/Clerk/Kajabi event),
not scheduled.

## Convex (`convex/crons.ts`)

| Cron | Interval | Purpose | Recommendation |
| --- | --- | --- | --- |
| `run-first-contact-sla` | hourly | First-contact SLA sweep | Keep |
| `send-grace-period-final-warning` | hourly | Seat grace warning | Keep |
| `check-seat-expiration` | hourly | Seat expiry/grace/release | Keep |
| `process-discord-action-queue` | 6h | Discord queue catch-up | Keep (legacy Discord surface) |
| `process-pending-clerk-deletions` | 5 min | Clerk deletion queue | Keep |
| `retry-pending-deletions` | hourly | Stuck B2 deletions | Keep |
| `audit-video-room-name-drift` | 6h | Duplicate room-name audit | Keep |
| `audit-recording-transfer-drift` | hourly | Daily→B2 transfer audit | Keep |
| `audit-recording-retention-drift` | hourly | Retention purge audit | Keep |
| `expire-inventory-holds` | 5 min | Release unpaid holds | Keep |
| `audit-inventory-drift` | daily 05:00 | Inventory/ledger reconciliation | Keep |
| `reconcile-resend-suppression-list` | 6h | Resend suppression sync | Keep |
| `backfill-suppression-dashboard-relevant` | 24h | Idempotent flag backfill | Keep (or remove after backfill settles) |
| `fetch-resend-metrics` | 6h | Email metrics baseline | Keep |
| `hard-delete-expired-chat-files` | 24h | Chat retention | Keep |
| `cleanup-migrated-convex-storage-blobs` | 24h | Post-migration storage cleanup | Keep |
| `cleanup-expired-workspace-b2-uploads` | daily 03:00 | Workspace retention | Keep |
| `cleanup-orphan-b2-objects` | weekly Sun 04:00 | Orphan B2 sweep | Keep |
| `cleanup-expired-export-records` | hourly | Export artifact TTL | Keep |
| `backfill-video-editor-storage-counter` | hourly | Storage counter backfill | Keep (idempotent; remove once settled) |
| `ops-stuck-fulfilment` | 10 min | Paid-but-unfinished order alerts | Keep (gated; replaces the Inngest cron) |

## Vercel crons

None: no `crons` key in `apps/platform/vercel.json`, `apps/web/vercel.json`, or
`apps/marketing/vercel.json`.

## GitHub Actions schedules

| Workflow | Schedule | Purpose | Recommendation |
| --- | --- | --- | --- |
| `convex-probe.yml` | Monday 12:00 UTC | Convex authz probe | Keep |

## Legacy `apps/web`

`apps/web` is not deployed anywhere and its Inngest functions are not synced to
the platform app. It still contains:

- `apps/web/inngest/functions/sessions.ts` — two hourly crons.
- `apps/web/inngest/functions/discord.ts` — an every-minute Discord queue cron.

Remove these with the app when the marketing/web surface retires. Do not wire
them into any Inngest environment in the meantime.

## Inngest URL drift

The 2026-12-05 live checkout failure was not a cron issue: a Preview deployment
overwrote the Production Inngest app URL because `INNGEST_SIGNING_KEY` was
shared across Production and Preview, so fulfilment executed with Preview
(test) credentials. See `deploy-promotion.md` → “Inngest Production app URL
points at a Preview deployment”. `/api/health/inngest` now fails loudly on a
host mismatch once `INNGEST_API_KEY` is set.
