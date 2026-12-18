# Cron inventory

Snapshot 2026-12-14 (updated 2026-12-18). Baseline from the Inngest org (`dlitorja`, Hobby 50K cap):
4,598 executions Dec 1–5 (9.2% of the monthly cap); ~95% came from two crons.
The goal is to keep only what the platform needs.

## Changes in this pass

| Job | From | To | Why |
| --- | --- | --- | --- |
| `kajabi-inbox-sync` (Inngest) | every 5 min | every 30 min | The inbox path ends in an admin approve click, so 30-min latency is invisible. Saves ~7.2K executions/month. |
| `kajabi-inbox-sync` (Inngest follow-up, 2026-12-18) | every 30 min | **hourly** + per-candidate work folded into the page step | Admin approval makes hourly latency invisible; page-step folding stops paying one Inngest step per historical purchase email on every poll. See Tech Queue #58. |
| `ops-stuck-fulfilment` (Inngest) | every 10 min | **removed** — Convex replacement is live | Removes ~4.3K Inngest executions/month. The 24h shadow passed; the function and its registration are deleted. |
| `unlinked-buyers-digest` (new, W5b) | daily (Convex) | gated `UNLINKED_BUYERS_DIGEST_ENABLED` | Count-only Discord nudge for buyers whose packs are still under `email:<address>`. The Admin panel is the list; no addresses go to Discord. |
| `send-access-review-notices` (W1c) | 15 min (Convex) | sender config in **Convex** env | One notice per past-review pack. Inert without `RESEND_API_KEY` + `EMAIL_FROM_TRANSACTIONAL`/`EMAIL_FROM`; raises `email.access_review.config` once/day and `/api/health/email` reports the config (503 on drift). |
| `tier2-digest` (new) | hourly tick (Convex) | gated to 09:00 America/Chicago | Axiom Tier 2 digest for Dee. Fires at minute 0 every hour and gates on the local hour so it does not move across DST. |
| `purge-neetocal-webhook-payloads` (new) | daily (Convex) | 30-day PII retention | Clears NeetoCal raw bodies; the body hash and classification stay for idempotency. A full batch schedules the next bounded batch. |

Check `convex/crons.ts`; the Convex scanner is `convex/opsAlerts.ts:runStuckFulfilmentAlert`. It needs `ALERT_WEBHOOK_URL` in the **Convex** environment and is gated by `OPS_STUCK_CRON_ENABLED`. The W5b digest (`convex/unlinkedBuyerDigest.ts`) uses the same webhook and is inert until both `UNLINKED_BUYERS_DIGEST_ENABLED=true` and `ALERT_WEBHOOK_URL` are set in Convex.

## Inngest — platform (`apps/platform`)

16 functions; 4 are cron-triggered. The other 12 are event-driven
(checkout/refund/onboarding/Clerk/Kajabi events), not scheduled.

| Cron | Interval | Purpose | Recommendation |
| --- | --- | --- | --- |
| `kajabi-inbox-sync` | hourly | Poll Resend for Kajabi purchase emails; admin approves. Pages of 100 each list and process their candidates in one step, so executions scale with pages rather than historical candidates. Reads `RESEND_RECEIVING_API_KEY` from the **Vercel** server env (the Inngest function runs there), not the Convex env; Resend has no read-only receiving scope, so it is a Full-access key. | Keep (slowed + page-step folded) |
| `onboarding-follow-ups` | hourly at :15 | 48h/5d student nudges, 7d admin check-in, 3d instructor review | Keep |
| `onboarding-questionnaire-reminders` | hourly | Reminder for an unsubmitted questionnaire, including students with no submission row | Keep |
| `admin-onboarding-stale-digest` | daily 09:00 | Stale invite digest | Keep |

`ops-stuck-fulfilment` is **not** registered in Inngest; the Convex cron below is
the only path.

## Inngest — marketing (`apps/marketing`)

Separate app id `mentorships-marketing` (`INNGEST_MARKETING_APP_ID`). 4 functions;
1 is cron-triggered.

| Cron | Interval | Purpose | Recommendation |
| --- | --- | --- | --- |
| `send-scheduled-digest` (`weekly-digest.ts`) | daily 09:00 | Marketing weekly digest email | Keep |

The marketing app must not use the generic `INNGEST_APP_ID`. A copied
`INNGEST_APP_ID=mentorships-platform` in the marketing Vercel project made both
apps sync the platform app and produced duplicate syncs.

## Convex (`convex/crons.ts`)

25 crons.

| Cron | Interval | Purpose | Recommendation |
| --- | --- | --- | --- |
| `run-first-contact-sla` | hourly | First-contact SLA sweep | Keep |
| `send-grace-period-final-warning` | hourly | Seat grace warning | Keep |
| `check-seat-expiration` | hourly | Seat expiry/grace/release | Keep |
| `process-discord-action-queue` | 6h | Discord queue catch-up | Keep (legacy Discord surface) |
| `process-pending-clerk-deletions` | 5 min | Clerk deletion queue | Keep |
| `retry-pending-deletions` | hourly | Stuck B2 deletions | Keep |
| `purge-neetocal-webhook-payloads` | 24h | Clear NeetoCal raw bodies after 30 days; schedules the next batch while rows are due | Keep |
| `audit-video-room-name-drift` | 6h | Duplicate room-name audit | Keep |
| `audit-recording-transfer-drift` | hourly | Daily→B2 transfer audit | Keep |
| `audit-recording-retention-drift` | hourly | Retention purge audit | Keep |
| `ops-stuck-fulfilment` | 10 min | Paid-but-unfinished order alerts (gated by `OPS_STUCK_CRON_ENABLED`; needs `ALERT_WEBHOOK_URL`) | Keep (replaces the Inngest cron) |
| `expire-inventory-holds` | 5 min | Release unpaid holds | Keep |
| `audit-inventory-drift` | daily 05:00 | Inventory/ledger reconciliation | Keep |
| `reconcile-resend-suppression-list` | 6h | Resend suppression sync | Keep |
| `backfill-suppression-dashboard-relevant` | 24h | Idempotent flag backfill | Keep (or remove after backfill settles) |
| `fetch-resend-metrics` | 6h | Email metrics baseline | Keep |
| `hard-delete-expired-chat-files` | 24h | Chat retention | Keep |
| `cleanup-migrated-convex-storage-blobs` | 24h | Post-migration storage cleanup | Keep |
| `cleanup-expired-workspace-b2-uploads` | daily 03:00 | Workspace B2 retention; the sole source of truth (no B2 lifecycle rule) | Keep |
| `cleanup-orphan-b2-objects` | weekly Sun 04:00 | Orphan B2 sweep | Keep |
| `cleanup-expired-export-records` | hourly | Export artifact TTL | Keep |
| `backfill-video-editor-storage-counter` | hourly | Storage counter backfill | Keep (idempotent; remove once settled) |
| `tier2-digest` | hourly tick, gated to 09:00 America/Chicago | Axiom Tier 2 digest | Keep |
| `unlinked-buyers-digest` | 24h | Count-only Discord nudge, gated `UNLINKED_BUYERS_DIGEST_ENABLED` | Keep (inert by default) |
| `send-access-review-notices` | 15 min | One notice per past-review pack; inert without sender config | Keep |

## Trigger.dev scheduled tasks

14 `schedules.task` crons.

| Task | Schedule (UTC) | Purpose | Deletes? |
| --- | --- | --- | --- |
| `convex-database-backup` | `0 2 * * *` | Convex table export → B2 (`convex-backups/`) | Old backup versions only |
| `cleanup-expired-storage` | `0 3 * * *` | Calls `/api/storage/cleanup` (legacy storage cleanup path) | Expired storage rows |
| `convex-storage-backup` | `15 3 * * *` | Every Convex Storage blob → B2 (`convex-storage-backup/sha256/`) + manifest | No |
| `cleanup-expired-onboarding-artwork` | `45 3 * * *` | Onboarding artwork retention | Yes, after retention |
| `delete-expired-workspace-content` | `0 4 * * *` | Workspace content retention deletion | Yes |
| `cleanup-expired-call-recordings` | `0 5 * * *` | Recording retention purge (uses scoped `RECORDINGS_B2_*`) | Yes |
| `convex-storage-orphan-report` | `0 5 * * 1` | Weekly unreferenced-blob report + B2 coverage check | No |
| `reconcile-recordings-bucket` | `0 6 * * 0` | Weekly recordings bucket reconciliation | Yes, reconciled orphans |
| `lcp-monitor` | `0 */6 * * *` | LCP monitor | No |
| `send-recording-retention-warnings` | `0 10 * * *` | Recording retention warnings | No |
| `send-workspace-retention-warnings` | `0 10 * * *` | Workspace retention warnings | No |
| `cleanup-export-artifacts` | `15 * * * *` | Export artifact TTL | Yes |
| `send-session-reminders` | `*/15 * * * *` | Session change notifications | No |
| `production-health-check` | `*/15 * * * *` | Production health probe | No |

See `docs/runbooks/convex-storage-backups.md` for the manifest, restore drill and
the approval gate on deletion.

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
points at a Preview deployment”. `/api/health/inngest` fails loudly on a host
mismatch once `INNGEST_API_KEY` is set; it also reports the app's
`latestSync.status` so a duplicate sync is visible.
