# PostHog / Axiom staging alerting policy

**Status:** staging-only code/tests/config placeholders; **default OFF and
dry-run**. No production activation, deployment, vendor API calls, Discord
webhook changes, or secret reads were performed by this change.

## Routing model (extends existing observability, not a second framework)

| Source | Route | Implementation |
| --- | --- | --- |
| PostHog production new issue / regression / spike | Existing `sendOpsAlert` → `ALERT_WEBHOOK_URL` (when all gates open) | `apps/platform/lib/alerts/posthog-alerts.ts` |
| PostHog checkout / booking / workspace / payment errors | Existing `sendOpsAlert` when high severity; otherwise Tier 2 digest | same |
| Low-severity relevant items | Batched digest only (no per-occurrence Discord alert) — `DigestBatcher` + existing `opsAlerts` warning / Tier 2 digest ingestion (`recordOpsAlertForDigest`) | `apps/platform/lib/alerts/digest.ts`, `apps/platform/lib/ops-alerts.ts` |
| Unrelated low-severity noise | Dropped/ignored | `posthog-alerts.ts` |
| Axiom infra logs/traces | Pure monitor definitions (no live provisioning) | `apps/platform/lib/alerts/axiom-infra-alerts.ts` |

Existing `apps/platform/lib/ops-alerts.ts` (`sendOpsAlert`, Convex
`opsAlerts`, Discord webhook) and `convex/tier2Digest.ts` remain the single
delivery/digest paths. PostHog payloads use an allowlist of validated IDs,
error code, and correlation fields only; raw messages, emails, bodies, tokens,
keys, and signed URLs are never accepted or rendered.

## PostHog policy rules

- **Production only:** only `environment === "production"` can page; staging /
  preview / local signals are dropped.
- **Allowlisted categories:** `new_issue`, `regression`, `spike`,
  `checkout_error`, `booking_error`, `workspace_error`, `payment_error`.
  Unrelated noise (e.g. marketing) is ignored.
- **Severity:** high/critical/error signals for allowlisted categories route
  to existing Discord ops alert; low/warning/info relevant signals route to
  digest. Low-severity *unrelated* noise is ignored.
- **Entity guards:** `productId` is required for all alerts; `workspaceId` is
  required for checkout/booking/workspace/payment errors. Null, empty,
  whitespace, placeholder, email-shaped, or URL-shaped product/workspace IDs
  drop the alert before any payload is built. Optional workspace IDs are
  omitted rather than emitted blank.
- **Dedupe/cooldown:** page dedupe key is
  `posthog.page:posthog:<category>:<productId>:<workspaceId|product>:<issueId>`
  with a 15-minute window (existing Convex `opsAlerts` durable dedupe);
  digest key uses a 24h window. Repeated occurrences increment digest counts,
  never per-occurrence Discord sends.
- **Recurrence-check resolution:** `evaluatePostHogResolution()` /
  `shouldResolvePostHogIssue()` in `apps/platform/lib/alerts/recurrence.ts`
  require an explicit fresh `PostHogRecurrenceCheck` covering a full window
  (default 24h, minimum 60s) with `observedOccurrences === 0` and
  `checkedAt` within 5 minutes of `now`. Missing, stale, mismatched, or
  recurrence-observed checks refuse resolution. A quiet period alone never
  auto-resolves an issue.
- **Sanitized evidence:** the returned ops alert context is an allowlist
  (`category`, `issueId`, `productId`, optional `workspaceId`/`domain`/
  `errorCode`/`eventName`, `occurrenceCount`, environment, and correlation).
  Existing `sanitizeAlertContext` also redacts sensitive keys and emails.

## Shared correlation

`apps/platform/lib/alerts/correlation.ts` is the single correlation helper:

- `requestId`: explicit input → `x-request-id` header → generated UUID.
- `releaseSha`: `VERCEL_GIT_COMMIT_SHA` → `NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA`
  → `RELEASE_SHA` → `NEXT_PUBLIC_RELEASE_SHA` → `"unknown"`.
- `$app_version`: explicit/app-version env → release SHA → `"unknown"`.

The same fields are attached:

- **Axiom logs/events:** top-level `requestId`, `releaseSha`, `$app_version`
  in `apps/platform/lib/observability.ts` (and forwarded from the browser
  client route).
- **PostHog:** `captureServerException` / `captureClientException` properties
  include `requestId`, `releaseSha`, `$app_version`; the browser client
  registers `releaseSha` and `$app_version` for all events.
- **Browser build path:** browser modules read `NEXT_PUBLIC_APP_VERSION`,
  `NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA`, and `NEXT_PUBLIC_RELEASE_SHA` directly
  (literal `process.env.NEXT_PUBLIC_*` member access) before passing them into
  the helper, so Next.js inlines them; server paths still prefer
  `VERCEL_GIT_COMMIT_SHA` / server env sources.
- **Alerts:** `safeContext` and Axiom infra alert context contain the same
  three fields.

## Unsubscribe/cleanup for already-removed targets

Existing mechanisms inspected:
- `users.notificationPreferences` is a per-user email preference blob (only
  `recordingReadyEmail` currently allowed); there is no per-user ops-alert
  subscription table.
- `opsAlerts` rows are durable audit/dedupe state; resolved rows stay for
  audit; Convex `markOpsAlertDelivered`/`resolveOpsAlertByKey` are idempotent.
- Resend suppression cleanup is in `convex/actions/resendSuppressionList.ts`
  and handles removed active-set entries via `removed` rows; it is email
  suppression, not Discord alert subscriptions.
- `users.hardDeleteUser` cleans aliases/uploads/invitations but does not touch
  alert target registries (none exist yet).

`apps/platform/lib/alerts/recipient-cleanup.ts` provides the idempotent pure
cleanup seam for staging alert recipients/targets/entities:
- Removing an already-removed recipient returns `changed: false`,
  `alreadyRemoved: true`.
- Orphaned targets referencing removed/absent recipients, products,
  workspaces, or entities are pruned; replay is a no-op.
- Invalid/blank IDs are skipped without throwing.
- Digest entries for removed products/workspaces can be pruned idempotently.
- No sends/unsubscribes or network calls occur. Wiring a future recipient
  registry to this helper is an explicit follow-up decision.

## B2 scoped environment confirmation during swap

Alerting code does **not** read, write, or print B2 credentials. Name-only
confirmation from the current code/doc path:

- `trigger.config.ts` syncs `B2_KEY_ID` / `B2_APPLICATION_KEY` only when
  present and `WORKSPACE_STORAGE_B2_KEY_ID` /
  `WORKSPACE_STORAGE_B2_APPLICATION_KEY` via `collectWorkspaceScopedB2Env`
  (both-or-neither, placeholders skipped); bucket config sync is opt-in with
  `SYNC_BUCKET_ENV_TO_TRIGGER=1`.
- `RECORDINGS_B2_KEY_ID` / `RECORDINGS_B2_APPLICATION_KEY` are dashboard-only
  in Trigger; operator must confirm both staging and prod.
- Per `docs/runbooks/b2-credentials.md`, any B2 swap/rotation must preserve
  all scoped names across Convex staging+prod, Trigger staging+prod, Vercel
  platform/drive, Cloudflare Worker (`B2_ACCESS_KEY_ID` /
  `B2_SECRET_ACCESS_KEY`), and operator scripts; resolve the
  `CONVEX_STORAGE_BACKUP_BUCKET` override and legacy migration source key
  dependencies before revoking the old shared key.
- **Blocker/confirmation status:** no B2 swap/rotation or secret-presence/API
  check was performed by this lane (no credentials read/printed). An
  authorized operator must perform live name-only presence confirmation
  before any swap; this alerting change leaves `trigger.config.ts` and B2
  resolution untouched.

## Axiom infra log/trace monitors

`apps/platform/lib/alerts/axiom-infra-alerts.ts` defines I1–I3:

| ID | Dataset | Rule | Notes |
| --- | --- | --- | --- |
| I1 | logs | `level=="error"` / `severity_number>=17`, errors ≥25 in 5m | counts across requests; groups by `source`, `releaseSha`, `$app_version`; request IDs are supporting details (`requestIds = make_list(requestId, 5)`) |
| I2 | logs | Trigger OTLP `severity_number>=17`, errors ≥3 in 10m | counts across requests; groups by task, `releaseSha`, `$app_version`; request IDs are supporting details |
| I3 | traces | trace `status_code>=500`/error/`level=="error"`, errors ≥3 in 10m | counts across requests; groups by service, `releaseSha`, `$app_version`; **trace field schema requires staging confirmation** |

- `AXIOM_INFRA_ALERTS_ENABLED` defaults off; `resolveAxiomInfraAlertSettings`
  requires safe non-placeholder datasets; `buildAxiomInfraMonitorPayloads`
  returns payloads only when enabled and fails closed otherwise.
- No `AXIOM_TOKEN`/dataset is read in tests; no live Axiom API call or
  monitor creation was performed. Existing A1–A9 definitions live in
  `scripts/axiom-monitors.mjs` and are not modified.
- Datasets are per-deployment via names (`AXIOM_INFRA_LOGS_DATASET`,
  `AXIOM_INFRA_TRACES_DATASET`, fallback `AXIOM_DATASET` for logs only).

## Config names (default-off; values not set by this change)

| Name | Default | Purpose |
| --- | --- | --- |
| `POSTHOG_ALERTS_ENABLED` | unset/false | Master kill switch; exact `true` required |
| `POSTHOG_ALERTS_DRY_RUN` | true (until exact `false`) | Dry-run guard; default true |
| `POSTHOG_ALERTS_DISCORD_ENABLED` | false | Explicit Discord delivery gate; also requires `ALERT_WEBHOOK_URL` |
| `POSTHOG_ALERTS_RECURRENCE_WINDOW_MS` | 24h | Resolution recurrence window |
| `AXIOM_INFRA_ALERTS_ENABLED` | false | Axiom infra definitions gate |
| `AXIOM_INFRA_LOGS_DATASET` / `AXIOM_DATASET` | unset | Logs dataset name (never commit a secret) |
| `AXIOM_INFRA_TRACES_DATASET` | unset | Traces dataset name (schema confirmation pending) |
| `AXIOM_NOTIFIER_ID` | existing ops-discord notifier id | Override if recreated |
| `NEXT_PUBLIC_APP_VERSION` | unset | Optional `$app_version`; falls back to release SHA |
| `ALERT_WEBHOOK_URL` | existing | Existing Discord webhook (credential; never log) |

## Staging verification / blockers

- Targeted tests cover correlation, entity guards, policy routing, dedupe/
  digest, recurrence checks, recipient cleanup, and Axiom definitions without
  network/vendor calls.
- **Blockers/decisions before any activation:**
  1. PostHog inbound webhook/source (delivery mechanism, signature/secret,
     dashboard project flag) is not configured; this PR implements the
     deterministic policy/dispatch seam only. Owner/Dee decision required.
  2. No live Discord sends in staging; `POSTHOG_ALERTS_DRY_RUN` remains true
     by default until an approved staging test.
  3. Axiom trace field names (`status_code`/`error`/`service.name`) need
     staging schema confirmation; no live monitor creation.
  4. Alert recipient/target subscription registry does not exist yet; cleanup
     helper is pure/staging. Decide whether to add a durable registry later.
  5. B2 scoped env live presence/swap confirmation is an operator-only gate
     (see above); no secret values handled here.
  6. No production/main promotion or deployment performed; coordinator owns
     guarded promotion.
