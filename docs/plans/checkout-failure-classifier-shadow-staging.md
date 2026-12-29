# Tech Queue #53 — Checkout Failure Classifier Shadow (Staging Design + Dry-Run)

**Status:** staging shadow-only prototype/tests/docs — **OPEN PR, NOT MERGED, NOT PRODUCTION-READY**  
**Date:** 2026-12-20 UTC  
**Scope:** deterministic rules-first checkout-failure shadow classifier with synthetic/redacted fixtures and dry-run alert envelopes. No live Stripe/PayPal/log/customer data, no vendor/model calls, no webhook/alert/env/schema changes, no sends or external writes.

## Why this is shadow-only

- No authoritative Tech Queue #53 acceptance criteria/policy was found in repo/tracking; all thresholds/quiet hours/revenue buckets below are **proposed config assumptions**, not approved policy.
- Existing production checkout/payment webhook handlers and ops alerts remain untouched. Future integration seams would be:
  - Stripe webhook handler (`apps/platform/app/api/webhooks/stripe/route.ts`) and PayPal webhook/capture handlers for normalizing failures (not modified here).
  - Inngest failed-payment tasks and `ops-alerts.ts` / Convex `opsAlerts` for future approved delivery (not modified here; dry-run only now).
- The pure classifier exports `normalizeShadowEvent`, `classifyEvent`, `runShadowWindow`, `revenueBucketFor`, `SHADOW_POLICY_DEFAULTS`, and the `checkout-failure-shadow-alert/v1` envelope type under `scripts/checkout-failure-shadow/classifier.ts`. No production import exists yet.

## Pipeline and guarantees

```
synthetic/redacted event
  -> preflight validation/rejection (size, forbidden keys, PAN/luhn, secrets,
     livemode, raw-PII marker/redacted-raw-fields, dataClass, provider, shape)
  -> minimized normalization (drop raw email/name/last4/message/metadata;
     hash opaque provider/customer/card/order/event refs)
  -> deterministic category/severity/revenue/priority/routing
  -> grouping/dedupe/suppression/reopen/escalation window state
  -> dry-run envelope (human triage only; no sends/writes)
```

### Categories / precedence (proposed)

Categories: `card_decline`, `insufficient_funds`, `authentication_required`, `expired_card`, `invalid_card_details`, `suspected_fraud`, `processor_outage`, `configuration_error`, `webhook_failure`, `duplicate_retry`, `refund`, `dispute`, `abandoned_checkout`, `unknown`.

Precedence:
1. Lifecycle event types (dispute/chargeback, refund, abandoned checkout, webhook signature/verification failure).
2. PayPal `issue` → `declineCode` → provider `code` from allowlisted code sets.
3. HTTP status fallback (5xx/429 → `processor_outage`; 401/403 → `configuration_error`).
4. Otherwise `unknown` with low confidence and mandatory human review.
5. Provider free-text `failure.message` and `metadata` are never used for decisions (prompt-injection resistant) and are dropped.

### Severity / revenue / priority / routing (proposed config)

- Revenue buckets use **nominal major units with no FX conversion**: none (0), low <25, medium 25–99.99, high 100–499.99, critical ≥500. JPY/KRW zero-decimal and common 2-decimal currencies have known minor-unit exponents; unknown currency exponent flags review; non-USD high/critical flags `non_usd_high_value_no_fx`.
- Base severity: suspected fraud, processor outage, configuration error, webhook failure, dispute = high; refund/unknown = medium; abandoned checkout = info; duplicate retry/decline-family = low. High/critical revenue raises floor to medium/high; attempts ≥2 escalate one step for payment failures and require review.
- Priority mapping: critical P0, high P1, medium P2, low P3, info P4.
- Routing: critical/high → `ops_oncall`; human-review medium/low → `review_queue`; info/non-urgent → `digest`. Quiet hours default assumption **UTC 05:00–12:00** (not DST-aware) defer only non-high/non-urgent items to digest; high/critical never deferred.
- Mandatory human-review triggers: any high/critical severity, revenue critical/high-value ≥500, repeated attempts ≥2, grouped recurring failures, outage burst (≥3 same-provider in 5m bucket), cross-customer decline burst (≥5 distinct customers in provider/category/5m bucket across separate orders/cards), mixed-currency group, refunds, disputes/chargebacks, suspected fraud, config/webhook failures, unknown/low confidence, non-USD high value without FX, unknown currency exponent. Quiet-hours routing is applied to final envelope severity/reasons as well as single-event classification; high/critical never defers.

### Dedupe / grouping / windows

- Event idempotency: hashed `evt_<sha256(provider:eventId)[:20]>`; replay suppressed as `duplicate_event` with persistent window state.
- Group keys (hashed refs only):
  - root outage/config/webhook: `cf-shadow:v1:root:<provider>:<category>:<signalCode>:<5mBucket>`
  - duplicate retry: `cf-shadow:v1:dupe:<provider>:<signalCode>:<orderRef|eventRef>`
  - same order: `cf-shadow:v1:order:<provider>:<orderRef>:<category>`
  - same card fingerprint: `cf-shadow:v1:card:<provider>:<cardRef>:<category>:<dayBucket>`
  - same customer: `cf-shadow:v1:customer:<provider>:<customerRef>:<category>:<dayBucket>`
  - fallback: event dedupe key.
- Proposed windows: 5-minute burst/group window, 30-minute suppression window; unchanged active groups suppressed as `deduped_active_window`; severity escalation or expiry reopens; deterministic sorting by timestamp/ref hash makes envelope output order-independent. Chained batch state preserves bounded active-window contributions (per group, capped at 200) so multi-call outage bursts escalate on actual cumulative counts, but prior contributions are dropped once a group is resolved or its suppression window expires so old failures cannot inflate a new alert. Cross-customer decline bursts are grouped across orders/cards by provider/category/5m bucket; burst emission records per-member suppression aliases in state (linked back to the burst key so resolving the burst also lifts member suppression) and later events in the same active burst bucket link to the active burst, preventing a burst member from alerting twice. No-order revenue fallback uses the largest event amount (major/minor/bucket kept together); mixed-currency review is evaluated after all group reasons are added.

### Privacy / validation / rejection

- Input must be `dataClass: "synthetic" | "redacted"`; `livemode: true` or `"true"` rejected.
- Event types are validated to a safe allowlist pattern (`^[a-z0-9_.:-]{1,120}$`); malformed/email-bearing event types are rejected (`invalid_event_type`) so arbitrary text cannot appear in classification/envelope fields.
- Raw-PII markers (`rawPii`/`containsRawPii`/`raw_pii` true) and raw `customer.email`/`name`/`cardLast4` on `redacted` inputs rejected with `raw_pii_forbidden`. Synthetic fixtures may include fake customer fields only to prove they are dropped/hashed and never emitted.
- Forbidden credential field names (PAN/card number/CVC/CVV/security code/PIN/password/secret/authorization/API key/access token) rejected.
- PAN-like 13–19 digit Luhn-valid values rejected; repeated bearer/token/private-key material rejected as `forbidden_secret_material`; payloads >32,000 UTF-8 bytes rejected; malformed/negative/oversized amounts, invalid dates/currencies/shapes rejected with typed `ShadowInputError` codes. Currency validation checks the full trimmed string (no silent truncation to three chars).
- Output contains only hashed refs (`cust_`, `card_`, `ord_`, `evt_`, `grp_`, `env_`), sanitized enum/code signals, numbers, and `droppedFields` field names (never values). No raw email/name/last4/message/metadata/order/customer ids in envelopes or rejected/suppressed records.
- No persistence/network I/O in classifier/dry-run; future live shadow would require approved sink, keyed HMAC refs (not bare SHA-256) with salt/rotation, retention/deletion schedule, restricted access, and DPA/privacy review. **Keyed HMAC + salt/rotation is a hard gate before any live data reads.**

### Dry-run envelope invariants

Schema `checkout-failure-shadow-alert/v1` asserts:
`deliveryMode: "dry_run"`, `liveSend: false`, `liveSends: 0`, `wroteAnything: false`, `recommendedAction: "human_triage_only"`, `allowedAutonomousActions: []`, `privacy.containsRawPii: false`, `privacy.hashedIdentifiers: true`, `privacy.rawCustomerFieldsIncluded: []`, deterministic `audit` versions/input hashes. No refunds, captures, charges, account changes, emails/customer contact, or webhook/env changes are possible.

## Assumptions / open #53 policy decisions (blockers, not invented policy)

1. Authoritative #53 taxonomy/category list, precedence rules, severity thresholds, and acceptance criteria are missing; current rules are proposed.
2. Revenue buckets are nominal major units **without FX**; decide FX/presentment-currency policy, non-USD handling, and amount limits.
3. Quiet hours default `05:00–12:00 UTC` is approximate (not DST-aware); decide timezone/DST policy and which priorities may defer.
4. Human-review owner, queue ownership, SLA, and escalation/escalation routing are unassigned; `humanReviewOwner` is explicitly placeholder config.
5. Live event coverage gaps in current repo handlers (e.g. PayPal denied/capture failure events, Stripe `payment_intent.payment_failed`, disputes, abandoned checkout) require separate approved changes before live shadow ingestion.
6. Retention/hash salt/rotation/deletion and allowed output sink for a future live shadow are unapproved; current shadow has no persistence.
7. Any model-assisted classifier or vendor (including Clef/Mammoth/Elephant candidates) is unevaluated; no vendor facts/pricing assumed and no external calls/spend made. Rules-first is the recommended v1.
8. Proposed evaluation targets from the preserved #53 design remain unvalidated on real labels; synthetic suite is regression coverage, not production accuracy evidence.

## Files / verification

- `scripts/checkout-failure-shadow/classifier.ts` — pure deterministic classifier, policy defaults, validation/rejection, dry-run envelope/window state.
- `scripts/checkout-failure-shadow/fixtures.ts` — synthetic/redacted fixtures and rejection cases (all identifiers/emails/names fabricated).
- `scripts/checkout-failure-shadow/dry-run.ts` — synthetic dry-run output with `deliveryMode:"dry_run"`, `liveRead:false`, `liveSend:false`, `liveSends:0`, `wroteAnything:false`, `networkCalls:0`, `autoSends:0`.
- `tests/unit/checkout-failure-shadow.test.ts` — 25 unit tests covering taxonomy/precedence/severity/revenue/priority/routing, human review, quiet hours (event + envelope paths), dedupe/grouping/windows, cross-customer bursts across separate orders/cards, chained batch burst escalation, burst member/active-burst suppression, resolved/expired contribution expiry, mixed-currency review, no-order max revenue, privacy/event-type/secret/PAN/oversized/raw-PII/livemode/malformed-input rejection, dry-run invariants, determinism.
- Commands:
  - `node_modules/.bin/vitest run tests/unit/checkout-failure-shadow.test.ts --config vitest.config.mjs`
  - `node_modules/.bin/tsx scripts/checkout-failure-shadow/dry-run.ts`
  - targeted `tsc`/`eslint`/`git diff --check` per lane report.

## Preserved evidence

- Old fork-local #53 design/prototype report (Step #53 evidence) preserved read-only on this fork: `/tmp/opencode/step53-evidence/checkout-failure-report.md`; branch bundle preserved untouched at `/tmp/opencode/step53-evidence/lane53-checkout-failure-branch.bundle`. This staging port preserves prior #55 work untouched as well.
