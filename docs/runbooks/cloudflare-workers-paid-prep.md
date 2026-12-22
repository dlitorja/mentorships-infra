# Cloudflare Workers Paid staging prep (D1 captures, Queues retry/DLQ, Cron reconciliation)

Status: **staging-only prep/proof, default-off, no live Cloudflare resources provisioned**.
This runbook covers the self-contained prep slice in `apps/edge-functions` for a
future Cloudflare Workers Paid cutover under a `$25/month` cap.

## Non-goals and existing work

- Workers Logs / Observability error alerting is already handled separately on
  `chore/cloudflare-worker-alerts` (`9cad9ca1`) and
  `docs/runbooks/cloudflare-worker-alerts.md`. Do not duplicate or enable it here.
- Worker + Kajabi dedupe is already complete. Do not merge branches or change
  `kajabi-ga4-bridge`.
- This prep does not deploy the Worker, create D1/Queues/Cron resources, add
  secrets, edit flags in a live environment, or cut over webhook traffic. The
  existing KV/Inngest path remains authoritative.

## Flag gate and kill switch

Every feature is **doubly gated** and fails closed. Values must be the exact
string `"true"`; missing, blank, unknown, or `"false"` values keep the path off.

| Flag | Default | Effect |
| --- | --- | --- |
| `WORKERS_PAID_ENABLED` | `"false"` | Master kill switch. All prep features require this. |
| `WORKERS_PAID_CAPTURES_ENABLED` | `"false"` | Sanitized D1 capture write on Worker responses. |
| `WORKERS_PAID_QUEUES_ENABLED` | `"false"` | Retry producer/consumer + DLQ scaffold. |
| `WORKERS_PAID_CRON_ENABLED` | `"false"` | Scheduled reconciliation/health pass. |
| `WORKERS_PAID_RETENTION_ENABLED` | `"false"` | Allows Cron to prune expired capture rows. |
| `WORKERS_PAID_DUAL_WRITE_ENABLED` | `"false"` | Reserved for explicit dual-write cutover stage (not enabled by prep). |
| `WORKERS_PAID_CUTOVER_ENABLED` | `"false"` | Reserved for explicit live cutover gate (never enabled by prep). |

Tuning values are clamped: `WORKERS_PAID_CAPTURE_RETENTION_DAYS` (default 14,
min 1, max 30) and `WORKERS_PAID_QUEUE_MAX_ATTEMPTS` (default 4, min 1, max 8).
No live IDs or secrets are committed in `wrangler.jsonc`; optional bindings are
commented placeholders only.

Optional bindings (only after approved provisioning):
`WORKER_CAPTURE_DB` (D1), `WEBHOOK_RETRY_QUEUE` (Queues), `WEBHOOK_DEAD_LETTER_QUEUE`
(Queues), `WEBHOOK_RETRY_STATE_KV` (KV dedupe state).

## D1 captures/logs prep

- Migration: `apps/edge-functions/migrations/0001_worker_captures.sql` creates
  `worker_captures` with only bounded metadata columns and indexes on
  `occurred_at`, `expires_at`, and `kind`.
- Writer: `src/lib/paid/captures.ts` normalizes routes to route patterns
  (`/shared/:token`, `/webhooks/stripe`, etc.), strips query strings, and
  stores only allowlisted tokens, HTTP status/outcome, bounded duration, attempt,
  and timestamps.
- Privacy: raw request/response bodies, PII/emails, signatures, tokens, signed
  URLs, and arbitrary error text are never accepted or persisted. Webhook bodies
  are only SHA-256 hashed (not stored) up to 64 KiB; larger bodies are not
  hashed. Dedupe uses a unique SHA-256 `dedupe_key` with `INSERT OR IGNORE`.
- Fail-safe: D1 errors and missing bindings return `{ recorded: false }` without
  throwing into webhook/share handlers or changing the HTTP response.
- Retention: rows carry `expires_at` from the clamped retention days; pruning is
  only performed by Cron when `WORKERS_PAID_RETENTION_ENABLED=true`.

## Queues retry/dead-letter scaffold

- Message: versioned sanitized envelope (`version`, `kind`, `provider`, `route`,
  safe `eventId` or `bodySha256`, `idempotencyKey`, status, failure code,
  attempt, timestamps). No raw webhook payload/signature/token/email.
- Producer: `enqueueWebhookRetry` only queues retryable downstream failures
  (HTTP 408/429/5xx or explicit retryable failure codes). 2xx/3xx, 4xx, invalid
  signatures, validation errors, and sandbox PayPal routes are never queued.
  Dedupe keys are stored in KV with a 24-hour TTL; queue send errors fail closed
  and are not recorded as sent.
- Consumer: `handleWebhookRetryBatch` validates message shape, dedupes by
  `(idempotencyKey, attempt)`, and requires an approved replay adapter. The
  Worker scaffold ships **without** an automatic replay adapter so it
  acknowledges and skips rather than guessing at live replay. Successful
  replays ack; retryable failures requeue with deterministic exponential
  backoff `60s * 2^(attempt-1)` capped at `3600s`; after max attempts (or a
  non-retryable replay failure) the message moves to the dead-letter queue.
  Dead-letter messages are never auto-replayed. Queue failures clear the
  processed marker and request platform redelivery instead of silent ack.
- The Worker `queue` handler is fail-safe: unexpected errors ack rather than
  causing a retry storm in the prep stage.

## Cron reconciliation and health

- `src/lib/paid/reconciliation.ts` implements `runScheduledReconciliation`,
  wired to the Worker `scheduled` handler. Disabled or unconfigured means zero
  D1 calls. When enabled it counts total/expired/retry/dead-letter/reconciliation
  captures, optionally prunes expired rows, and reports `healthy` (no
  dead-letter captures). D1 errors return an unhealthy result without throwing.
- `/health` stays byte-shape compatible when the master flag is off. Only when
  `WORKERS_PAID_ENABLED=true` does it include a `paidPrep` snapshot containing
  booleans and clamped numeric settings (never secrets, IDs, or payloads).

## Synthetic proof evidence (offline, zero Cloudflare network calls)

Command run in the staging worktree:

```bash
PATH="/home/sprite/.local/share/mise/installs/node/24.24.0/bin:$PATH" \
MISE_NODE_VERSION=24.24.0 \
pnpm --filter @mentorships/edge-functions typecheck

PATH="/home/sprite/.local/share/mise/installs/node/24.24.0/bin:$PATH" \
MISE_NODE_VERSION=24.24.0 \
pnpm exec vitest run --config vitest.config.mjs apps/edge-functions/src/lib/paid/paid.test.ts
```

Results: typecheck exit `0`; 19/19 synthetic tests passed. Coverage includes:

- default-off gate (no D1, queue, or KV calls) and master/feature double gate;
- route/event/body-hash sanitization proving no synthetic PII, raw payload,
  signature, query token, or signed URL appears in D1 bind args, queue messages,
  KV state, or health output;
- capture dedupe, D1 error swallowing, body-size limit, and retryable status
  classification;
- retry producer dedupe, 4xx/invalid-signature exclusion, attempt cap, backoff
  values (`60, 120, 240, 480`, capped `3600`), send-failure fail-closed;
- consumer success/dedupe, requeue with backoff, max-attempt DLQ, non-retryable
  DLQ, no auto-replay of dead letters, queue-error redelivery, missing
  store/replay fail-closed;
- synthetic dual-write proof: one sanitized capture + one queue message, duplicate
  enqueue suppressed, successful replay recorded once, no raw data leaked;
- Cron default-off/no-D1, missing binding, D1 error, aggregate health,
  retention-disabled vs retention-enabled pruning, and default `/health` shape.

## D1 permission blocker and operator gate

The available Cloudflare API token **lacks D1 permission**. Live D1 creation,
migrations, binding activation, Queue/Cron provisioning, and Worker deployment
were not attempted. No alternate credentials, dashboard, token edits, or API
bypass were used, and no live IDs were invented.

To clear the gate, an authorized operator must use a scoped Cloudflare API token
selected/approved outside this lane with the required account permissions
(at minimum D1 Edit plus Queues Edit and the Worker deployment permission for
the staging account), or an explicitly approved operator dashboard/CLI flow.
Verify the token's permissions before issuing any live command. The token value
must never be printed, committed, or stored in reports.

After approval only:

1. Provision staging-only D1 database and retry/dead-letter queues; record only
   non-secret resource names/IDs in the approved environment config, never in git.
2. Apply `migrations/0001_worker_captures.sql` with `wrangler d1 migrations apply`
   against the approved staging database and environment.
3. Add the commented bindings from `wrangler.jsonc` plus a KV namespace for
   retry dedupe state in the approved staging environment.
4. Run synthetic/dual-write proof against staging with flags off, then enable
   captures/dual-write in staging while keeping cutover disabled; verify no
   duplicate downstream effects and no raw payload/PII in D1/queue output.
5. Only after explicit approval, enable queues/cron/retention/cutover per the
   staged rollout, then monitor cost/error metrics.

## `$25/month` cap guardrail

- All prep defaults are off and no D1/Queues/Cron/paid resources were created or
  modified, so incremental vendor spend from this change is `$0`.
- Before any staging enablement, verify the account plan and budget alert in the
  Cloudflare dashboard against the `$25/month` cap; no cutover if projected
  usage or plan charges exceed it.
- Rollback/kill switch: set `WORKERS_PAID_ENABLED=false` (or feature flags false)
  and redeploy/update env flags. The existing KV/Inngest webhook path is
  unchanged and needs no rollback. Do not delete resources or data without
  explicit approval.
