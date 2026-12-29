# Support inbox alerting shadow (Tech Queue #55)

> Staging-ready implementation only. Default-off; no live schedule/deploy or
> enablement is performed by this change. Alerting-first shadow: read-only
> Resend received-email polling, minimal sanitized metadata, 7-day shadow,
> then gated urgent Discord + daily Muse digest seam. No autonomous replies,
> no sends, no mark-read, no LLM/vendor calls.

## Behavior

- **Poll:** `support-inbox-shadow-poll` (Inngest) cron `*/15 * * * *` plus
  event `support-inbox/shadow.poll`. Early return when
  `SUPPORT_INBOX_ALERTING_ENABLED` is not exact `true` — before any heartbeat,
  Convex call, or Resend fetch.
- **Resend read:** read-only `GET /emails/receiving?limit=25` + detail
  `GET /emails/receiving/<id>` using existing Vercel server env
  `RESEND_RECEIVING_API_KEY` (no send/mark-read/inbox mutation endpoints).
  Success responses are validated with Zod before use. Bounded to 5 list pages
  and 50 detail fetches per poll; transient 429/5xx and network/timeout retried
  up to 3 total attempts with bounded backoff (honors numeric `Retry-After` on
  429 up to 1s), permanent/schema failures fail closed and Inngest retries the
  step. Before spending the detail budget, the worker asks Convex
  `/support-inbox/shadow/filter-unseen` which hashed IDs are not already
  persisted, so known IDs skip detail fetches and a backlog larger than 50
  drains across subsequent polls instead of starving older mail. The worker
  persists opaque Resend pagination ids (`newestSeenId` / `pollCursor`) via
  `/support-inbox/shadow/poll-state`; when a scan reaches the 5-page or
  50-detail cap it records an incomplete scan and resumes from the last fully
  processed page on the next poll, rather than repeatedly scanning only the
  newest 125 rows. Checked non-support messages are recorded by hash only via
  `/support-inbox/shadow/mark-ignored` (no sender/subject/body, same 90-day
  retention), so unrelated mail is not detail-fetched again either. No `to` filter is sent to the list call because forwarded
  mail can rewrite the outer recipient; the local predicate accepts support@
  only:
  - case-insensitive `to` recipient equal to `support@huckleberry.art`, or
  - explicit recipient header (`to`, `delivered-to`, `x-original-to`,
    `x-forwarded-to`, `envelope-to`, `received-for`) equal to support@, or
    - a `To:` line inside a forwarded-message header block
    (`---------- Forwarded message ---------`, `Begin forwarded message`,
    `Original Message`) equal to support@. A mere body/signature mention is
    not accepted. For forwarded header blocks the original `From:` address is
    used as sender so distinct senders are not merged under the forwarder.
- **Idempotency / watermark:** Convex `supportInboxShadowState` persists one
  server-side `shadowStartedAt` (created once, never backdated) and monotonic
  `lastReceivedAt` + `lastEmailIdHash`. `supportInboxMessages` has a unique
  `by_emailIdHash` index (`sha256` of Resend email id) so replay/out-of-order
  retries are no-ops. The watermark advances only when `receivedAt` is newer
  (or equal timestamp with greater id hash); older unseen mail is still
  processed without moving the watermark backwards. HTTP `ensure` and
  `digest/run` ignore request bodies/clock overrides.
- **Grouping:** deterministic group key = `sha256(normalized sender email +
  NUL + normalized subject (strip Re:/Fwd:/Fw:, lower-case, collapse space))`.
  Same sender + subject (e.g. automated Convex notices) collapses to one
  digest entry with count, first/last/age, priority, sanitized sender/subject.
  Distinct senders are never merged. Digest entries cap at 50 groups; urgent
  alerts cap at 20 per run, 10/hour, 30/day with 24h per-group cooldown.
- **Daily digest fields:** sender, subject, age, priority only (plus grouped
  count/first/last ages). No bodies, excerpts, attachments, links, raw HTML,
  HTML scripts, credentials, or signed URLs. Sender/subject are sanitized,
  control-stripped, mention-neutralized, and truncated before storage and
  again before rendering.
- **Deterministic priority (no vendor/model calls):**
  - P1 urgent: prompt injection / phishing / sensitive credentials
    (quarantined), legal/privacy, account access, abuse, outage.
  - P2: billing/refund/dispute.
  - P3: technical, sales.
  - P4: general.
  - Quarantine is computed independently of which priority rule matched, so
    combined signals (e.g. account-access text plus a pasted password) still
    mark `quarantined: true`. Card numbers are redacted in stored/digested
    sender/subject text as well as body classification.
- **7-day shadow gate + activation:** Convex action `runSupportInboxDigest`
  uses its own server clock and persisted `shadowStartedAt`.
  - During the first 7 full days (7×24h) even exact-true delivery flags return
    only a sanitized preview; there are no urgent Discord fetches and no daily
    Muse digest fetches.
  - After ≥7 full days, urgent Discord requires
    `SUPPORT_INBOX_URGENT_DISCORD_ENABLED=true` (Convex env) and existing
    `ALERT_WEBHOOK_URL`; daily Muse digest requires
    `SUPPORT_INBOX_MUSE_DIGEST_ENABLED=true` (Convex env) and placeholder
    destination `SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_URL`. Missing webhook or
    destination returns undelivered with no fetch.
  - Urgent Discord runs on a standalone `/support-inbox/urgent/run` action
    invoked after each 15-minute poll (and as daily catch-up), so urgent mail
    does not wait for the daily digest; it reuses the `opsAlerts` pattern (row
    recorded before delivery, dedupe/cooldown, hour/day caps,
    `allowed_mentions.parse: []`, no mention pings). Groups are not sliced to
    20 before checking reservations: delivered/cooldown/in-flight groups are
    skipped first, and the per-run allowance (20 attempts) applies to pending
    alerts so groups beyond the first 20 are selected on later polls without
    starvation or duplicate alerts. Existing failed alert rows are retried
    before new reservations so a full hourly cap cannot strand a retry behind a
    newer message.
  - Daily Muse digest uses a persisted `lastDigestWindowEnd` cutoff and selects
    rows by ingestion time (`firstSeenAt`) since that cutoff, so late-arriving
    mail ingested after a digest query is included next time without gaps. The
    full window is read in bounded 500-row Convex pages (up to 20 pages /
    10,000 rows hard bound); message and group totals always reflect every row
    collected, rendered groups cap at 50 and disclose omitted groups, and if
    the page cap were hit the digest is left undelivered with the cutoff
    unchanged for retry. The claim is atomic per UTC day via
    `supportInboxAlertRuns` (`key` unique): completed days dedupe, failed
    (`undelivered`) deliveries and stale claims beyond the 5-minute lease can
    retry, and a successful delivery marks the day delivered + advances
    `lastDigestWindowEnd` atomically in the same mutation.
- **Retention:** `supportInboxMessages` stores only minimal sanitized metadata
  (`sender`, `subject`, `priority`, `urgent`, `quarantined`, `signalCode`,
  `receivedAt`, hash keys) with default `retainUntil = now + 90 days`; the
  bounded purge deletes expired message rows plus expired ignored-email
  hashes, expired support-inbox `opsAlerts` copies (90-day limit), and expired
  `supportInboxAlertRuns` rows (200-row batches). Both `runSupportInboxDigest`
  and `runSupportInboxUrgentAlerts` run this bounded cleanup before their
  default-off delivery checks, so retention also applies during shadow mode
  with delivery flags off. 90 days is a proposed default and needs
  ops/privacy confirmation; no destructive migration is included.
- **No replies/mark-read:** no Resend send API, reply path, or mark-read call
  exists. Human-approved reply UI/drafting remains a later dependency;
  `autoRepliesSent` is always 0.

## Config names (values are not set by this change)

| Runtime | Name | Purpose |
| --- | --- | --- |
| Vercel server env | `RESEND_RECEIVING_API_KEY` | Existing full-access Resend receiving key (read-only usage here) |
| Vercel server env | `SUPPORT_INBOX_ALERTING_ENABLED` | Master default-off kill switch for poll/digest workers (exact `true`) |
| Convex env | `SUPPORT_INBOX_URGENT_DISCORD_ENABLED` | Default-off urgent Discord activation after 7d shadow (exact `true`) |
| Convex env | `SUPPORT_INBOX_MUSE_DIGEST_ENABLED` | Default-off daily Muse digest activation after 7d shadow (exact `true`) |
| Convex env | `ALERT_WEBHOOK_URL` | Existing ops Discord webhook |
| Convex env | `SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_URL` | Placeholder Muse digest destination; exact target/API contract unresolved |
| Convex env | `CONVEX_HTTP_KEY` | Existing server-to-server HTTP auth |

## Execution cost

- 15-minute poll = 96 runs/day ≈ 2,880 executions/month (plus sparse daily
  digest ≈ 30/month). Step count is bounded to 1 heartbeat + ensure + up to 5
  list/detail steps + 1 ingest + at most 1 poll-state save; most 15-minute
  runs have 1 page with ≤26 messages and no new mail (still bounded to a few
  steps). On the Inngest
  Hobby 50K/month cap, 2,880 is ~5.8% and not material; note the default-off
  early return still consumes one scheduled execution per 15m once deployed
  unless the function is unregistered. No Resend/Convex/Discord/Muse spend is
  incurred in default-off mode; no vendor/model spend exists at all.

## Staging verification notes

- Dry-run: `node_modules/.bin/tsx scripts/support-inbox-shadow-dry-run.ts`
- Targeted tests:
  - `node_modules/.bin/vitest run tests/unit/support-inbox-shadow-policy.test.ts apps/platform/inngest/functions/support-inbox-shadow.test.ts --config vitest.config.mjs`
  - `node_modules/.bin/vitest run convex/supportInboxShadow.test.ts --config convex/vitest.config.mjs`
- No live Resend, Convex deployment, Discord, Muse, or email calls are made by
  tests/dry-run; all fixtures are synthetic `example.test` data.
