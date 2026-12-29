# Tech Queue #59 — Kajabi inventory sync shadow (design/prototype)

**Date:** 2026-12-18
**Lane/session:** `ses_work_kajabi_inventory_sync_20261218` on `opencode-test-kajabi-inventory-sync`
**Status:** IN PROGRESS — shadow design/prototype only. **Not DONE.** No writes to platform or Kajabi.
**Update 2026-12-18 (~23:30Z):** Dee decided **no Kajabi plan upgrade and no Public API add-on** (API reconciliation remains ideal planning context, but is excluded for now). The webhook-led shadow/alert-only design/prototype is in the companion document `docs/plans/2026-12-18-kajabi-webhook-led-inventory-shadow.md` and `packages/db/src/lib/kajabiWebhookInventoryShadow.ts`; this comparator is preserved and its prior review findings were fixed.
**Scope authority:** Dispatch prompt only. `/tmp/opencode/lane-tracking-latest.md` has no detailed Tech Queue #59 entry or linked criteria; no authoritative #59 acceptance criteria were found beyond the prompt.

## Guardrails and live-data blocker

- No production/env/secret access, no vendor calls, no Convex/Supabase reads or writes, no Kajabi writes, no webhook/DNS/Vercel/Clerk changes, no outreach.
- The prototype and fixture are **read-only and fixture-only**. All limits, platform spots and purchase events in the fixture are **synthetic samples**, clearly labelled in `packages/db/src/lib/fixtures/kajabiInventoryShadow.fixture.json`. Offer tokens/URLs come from committed repo docs/SQL; only the `ADNkiMXF -> 2149759054` crosswalk is documented in the repo, not live-verified.
- **Live read-only blocker:** this fork has no Kajabi read credential/session and no Convex deployment read credential (checked env names only; no values inspected or printed). Owner for live read-only access: **Dee/coordinator**. Until provided, the 15-instructor comparison is fixture evidence, not production inventory truth.
- **15-instructor cohort:** reconciled to the historical HUC-46 `instructor_inventory` 15-row cohort (`docs/post-merge/huc-46-public-offer-inventory.md`): 14 real slugs plus stale `lily-ghost` (documented there as never an instructor). This is historical repo evidence, not a live roster.

## Repo findings that drive the design

| Finding | Evidence | Impact |
| --- | --- | --- |
| Platform stores **remaining sellable** spots, not a configured capacity/limit | `convex/lib/inventory.ts` D-1 comment; `convex/instructors.ts` `oneOnOneInventory` writers/readers; `docs/plans/2026-11-30-platform-launch-readiness-remediation.md` D-1 | Prompt's "stored limit" has no platform schema field. A shadow run needs an explicit stored-limit/capacity snapshot or a new `capacity` field (widen migration), otherwise `limit - purchases` cannot be derived from platform alone. |
| Canonical Offer ID is inconsistent | `convex/schema.ts` `kajabiOfferMappings.offerId` is looked up by webhook `event.offer.id`; `packages/db/KAJABI_OFFER_MAPPINGS.sql` inserts public URL tokens (`ADNkiMXF`) into `offer_id`; `docs/runbooks/email-first-kajabi-onboarding.md` says numeric offer `2149759054` for public offer `ADNkiMXF` is missing from mappings | Numeric internal Kajabi ID (`offer.id`) should be canonical; public token is an alias via crosswalk. Existing token-keyed rows can miss numeric webhook IDs. |
| Mapping coverage gaps | SQL mappings cover 12 real slugs; `jeszika-le-vye` and `kim-myatt` exist only in legacy `apps/marketing/lib/instructors.ts` URLs; `lily-ghost` is stale; placeholders `jordan-1on1`, `rakasa-group`, `REPLACE_ME` | Resolver must support crosswalk, token aliases, checkout-URL fallback, legacy/placeholder rejection, missing coverage. |
| Multiple mappings | `neil-gray`: `ADNkiMXF` + `NTLKLf3F`; `oliver-titley`: `AszD8huP` + `iSLmoxMk`; `rakasa` group placeholder | Need active/legacy marking; multiple active aliases must combine into one pool and be flagged, conflicts must not guess. |
| Duplicate event types can double-decrement inventory | `apps/marketing/app/api/webhooks/kajabi/route.ts`: `purchaseId` includes `event.event` (`kajabi:<event>:<offerId>:<transactionId>:<email>`), while onboarding comment notes Kajabi can send both `purchase.created` and `payment.succeeded` for one payment | The webhook's `applyInventoryChange` idempotency is per event name, not per transaction. Shadow fixture includes this case; API reconciliation should dedupe by transaction ID. |
| Webhook auth/rate-limit risk | `docs/post-merge/kajabi-webhook-security.md`: User-Agent forgeable, no HMAC; 10 req/60s per-IP; 100/h long window not wired | Webhook-only cannot be the sole correctness boundary. |
| Repo has conflicting sync-path docs | Webhook route/docs exist, while `docs/runbooks/kajabi-purchase-inbox.md` and `apps/platform/inngest/functions/kajabi-inbox-sync.ts` say the current Kajabi plan does not expose webhooks and use Resend inbox polling (hourly `0 * * * *`, admin review queue) | Email inbox is an onboarding review queue, not a real-time inventory ledger (no numeric offer ID, refund, subscription or quantity truth). Confirm current Kajabi plan/API availability with Dee. |
| Platform-native checkout and manual edits also move `oneOnOneInventory` | `convex/lib/inventory.ts` holds/consume/release; `inventoryChangeLog` manual updates; `convex/seatReservations` releases | Expected-spot formula must eventually include platform-native net consumption + manual adjustments, or comparisons will show false drift. Prototype isolates Kajabi purchases and flags this gap. |

## Shadow design

### 1. Canonical Offer ID and mapping

Canonical key (recommendation): **Kajabi internal numeric offer ID (`offer.id` from webhook/API)**.

- `publicOfferToken` (e.g. `ADNkiMXF`, extracted from `/offers/<token>/checkout` or bare URL): alias only.
- `kajabiOfferMappings` in Convex remains runtime lookup source, but rows should be keyed by the canonical numeric ID; token-keyed rows are flagged `mapping_key_not_canonical`.
- Price IDs (`stripePriceId` / `paypalProductId`) are **not** Kajabi offer IDs; they identify native platform checkout products and map to `(instructorSlug, mentorshipType)` only, never used as the Kajabi canonical key.
- Billing model is required per offer: `one_time` vs `subscription` (currently absent from mapping schema; fixture models the required field).
- Resolution precedence implemented in `resolveOfferMappings`:
  1. explicit crosswalk (`kajabiOfferId` ↔ `publicOfferToken` ↔ instructor/type/billing model);
  2. exact numeric ID mapping;
  3. token alias / runtime mapping lookup with `mapping_key_not_canonical` + `legacy_token_only_mapping` flags;
  4. checkout URL token fallback with `checkout_url_only_mapping` low confidence;
  5. placeholders/unparseable ids ignored and reported; alias mapped to multiple targets is a conflict; multiple active aliases for the same target are flagged and combine into one pool;
  6. missing mapping yields `unknown`, no name-based guessing.

### 2. Expected platform spots formula

Base formula:

```
expectedSpots = storedLimit - netEligiblePurchases
```

Purchase rules (prototype `computePurchaseLedger`):

| Source/status | Treatment | Flags / assumptions |
| --- | --- | --- |
| Paid / completed / succeeded (`quantity` default 1, positive integer) | Count `quantity` for one-time offers | Missing quantity defaults to 1 as webhook schema does; invalid quantity throws. |
| Refunded (same transaction as paid) | Net 0 (releases seat) | `refund_matched_to_purchase`; partial refund still conservatively consumed (`partial_refund_conservative_consumed`) until policy decides. |
| Refund without paid row | Net 0; do not subtract below zero | `orphan_refund`; needs ledger review. |
| Canceled / cancelled | Net 0 (released) | `canceled_released`; cancellation authority must be confirmed from Kajabi API/export. |
| Pending / failed | Excluded | `excluded_pending_or_failed`. |
| Duplicate transaction/event rows | Collapse by transaction ID; count once | `duplicate_purchase_event_collapsed` (different event types e.g. purchase.created + payment.succeeded), `duplicate_transaction_row_collapsed` (identical), `duplicate_quantity_conflict` uses max and flags. |
| Subscriptions | Count one active seat per `subscriptionId`, collapse renewals | `subscription_renewal_collapsed`; missing subscription ID on renewal flagged and counted once only if grouped, otherwise low confidence. |
| Unmatched/ambiguous offer reference | Not attributed | `unmatched_purchase_offer` / `ambiguous_purchase_offer`; not guessed. |
| Duplicate rows disagreeing on target | Not attributed | `ambiguous_purchase_offer`. |

Assumptions/gaps:

- Purchase ledger must be independent of platform `inventoryChangeLog` (using the platform write log would be circular). Preferred source is Kajabi API transactions/subscriptions/refunds (or an exported ledger); webhook event log is interim; Resend `kajabiPurchaseInbox` is insufficient (review queue, no numeric offer ID/refund/quantity/subscription data).
- Platform-native checkout purchases, holds, seat releases and manual inventory edits also change `oneOnOneInventory`; expected formula needs a separate adjustment term or a capacity baseline before production reconciliation.
- `storedLimit` is not in the current platform schema; fixture uses synthetic samples. Do not infer capacity from remaining spots.

### 3. Prototype and fixture evidence

Files (staging branch `feat/kajabi-inventory-sync-shadow`, base `origin/staging` `4feafec`):

- `packages/db/src/lib/kajabiInventoryShadow.ts` — pure read-only resolver/ledger/comparator; no network/database/write APIs.
- `packages/db/src/lib/fixtures/kajabiInventoryShadow.fixture.json` — clearly labelled synthetic fixture for the 15-row HUC-46 cohort with real mapping/token shapes and documented crosswalk.
- `packages/db/src/lib/kajabiInventoryShadow.test.ts` — 20 unit tests covering fixture flow plus canonicalization conflicts, alias preservation, conflict-row handling, subscription refund edge cases, ambiguity refusal, negative expected spots, duplicate quantity conflicts, partial refund, cancellation, and subscription renewal without ID.

Fixture summary (synthetic data; **not live**):

- Rows: 15. Compared: 14. Match: 11. Drift: 3. Unknown: 1 (`lily-ghost` stale, no platform row/mapping).
- Mapping confidence: high 11, medium 1 (`oliver-titley` multiple active mappings), low 2 (`cameron-nissen` token-only, `jeszika-le-vye` checkout URL-only), none 1 (`lily-ghost`).
- Canonical numeric resolved: 12. Token-only mapped: 2. Legacy alias present in target: 3. Missing/ambiguous: 1.
- Purchases: 24 input rows -> 21 deduped transactions; 18 eligible paid rows; 2 excluded pending/failed; 1 unmatched; 2 refunds applied; 2 duplicate rows collapsed; 2 subscription renewals collapsed.
- Drift cases:
  - `cameron-nissen`: expected 0 vs platform 1 (+1) with low-confidence token-only mapping — investigate mapping/crosswalk before treating as real drift.
  - `jordan-jardine`: expected 3 vs platform 2 (-1) with duplicate event types for one transaction — matches the webhook double-decrement risk.
  - `nino-vecia`: expected 1 vs platform 2 (+1) with duplicate transaction row — consistent with a missed/not-applied decrement or fixture drift.
- Edge/global flags: placeholder mappings ignored (`jordan-1on1`, `rakasa-group`, `REPLACE_ME` group URL); `oliver-titley` multiple active offers; unmatched purchase `unknown-ash-offer`; `neil-gray` documented numeric ID `2149759054` resolves while token aliases/legacy `NTLKLf3F` are flagged; `rakasa` group has placeholder/no real mapping; `malina-dowling` orphan refund; `keven-mallqui` subscription renewals collapsed; `kim-myatt` refund matched.

Run: `pnpm test:unit --run packages/db/src/lib/kajabiInventoryShadow.test.ts` (20/20 pass locally).

## Decision memo: API reconciliation vs webhook-only (planning context; superseded by Dee's no-add-on decision)

> **Update 2026-12-18:** Dee declined the Kajabi plan upgrade and Public API add-on. The recommendation below is retained as planning context only; the implemented no-add-on path is webhook-led shadow/alert-only in `docs/plans/2026-12-18-kajabi-webhook-led-inventory-shadow.md`.

| Criterion | Webhook-only | API reconciliation (+ webhook fast path) |
| --- | --- | --- |
| Correctness/coverage | Only delivered purchase-ish events (`purchase.created`, `payment.succeeded`, `order.created`); no refunds, cancellations, subscription lifecycle, or backfill. Missing mapping = permanent 404. | Pulls offers, transactions, subscriptions and refunds; can backfill and reconcile all 15 instructors; state derived from full ledger, not deltas. Depends on API scope/plan. |
| Latency/freshness | Seconds on delivery | Poll cadence freezes freshness (e.g. hourly worst case ~60 min, daily ~24 h) unless webhook remains as fast path; API reconcile repairs after the fact. |
| Idempotency/dedupe/replay | Convex dedupes on `purchaseId`; current `purchaseId` includes event name, so same transaction from two event types can decrement twice. Replays after 4xx/404 are not replayed by Kajabi; no transaction-level reconciliation. | Dedupe/upsert on canonical transaction ID + subscription ID; replay-safe recompute; naturally collapses event-name duplicates and renewals. |
| Drift detection/recovery | None; missed/duplicate/refund drift persists until manual inventory edit. | Every run compares expected vs platform spots, flags mapping gaps/conflicts/orphans, recovers missed/refund events; can gate writes after shadow clean. |
| Operational cost/effort (assumptions) | Build ~0 now; must still fix event dedupe/canonical mapping for safety. Run cost low for 15 instructors (< few hundred events/mo assumed). Ongoing manual incident/reconciliation time and forged-write exposure. | Build ~1–3 engineer-days assumption for read-only client, canonical crosswalk, ledger, shadow schedule, alerts/tests/runbook. Scheduled runs: hourly 720/mo or daily 30/mo; ~1–25 vendor requests/run assumed, likely <$10–20/mo compute/vendor add-on under assumptions. Confirm vendor plan/pricing with Dee. |
| Rate limits | Existing 10 req/60s per IP; 100/h long policy declared but not wired; legitimate burst 1–5 events/purchase. | Need confirmed Kajabi API plan limits and incremental/cursor fetch; paginate with backoff; low-frequency schedule avoids pressure. |
| Security/privacy | Forgeable User-Agent, no HMAC; rate limit + alerting only; attacker who knows offer IDs can exhaust stock; purchaseId contains buyer email in Convex. | Scoped read-only credential in secret store; no PII in logs; keep buyer refs hashed/minimized; webhook fast path still needs tighter auth if kept. |
| Failure modes | Missed delivery, endpoint outage, 404 mapping, 429/400 drops, cross-event duplicate, stale mapping, no refund/cancel, vendor plan may not expose webhooks (email inbox is review-only/hourly). | Credential expiry/revocation, vendor API outage/rate-limit/schema change, pagination truncation, wrong crosswalk, settlement/refund lag vs webhook timing; require as-of snapshot + in-flight grace window and alerts. |

**Recommendation: adopt API reconciliation as the authoritative inventory safety net and treat webhook as a low-latency notification fast path — do not ship webhook-only as the long-term inventory sync.**

Conditions before any reconciliation writes (owner Dee/coordinator unless noted):

1. Confirm Kajabi plan exposes read-only API access for offers/transactions/subscriptions/refunds and provide scoped read-only credentials to the lane (or approve a read-only export path if API is unavailable).
2. Build/approve canonical offer crosswalk (numeric `offer.id` ↔ public token ↔ instructor/type ↔ billing model) and backfill missing numeric mappings (e.g. `2149759054` -> `ADNkiMXF`) in a separate reviewed change.
3. Define and source `storedLimit` (explicit capacity field or vendor config snapshot) and include platform-native checkout/manual adjustments in the expected formula.
4. Run shadow reconciliation for an agreed window (e.g. hourly or daily) on the 15 instructors; require 15/15 mapped, no unexplained drift, duplicate/refund/subscription cases clean. Zero writes during this window.
5. If webhook fast path is enabled, fix transaction-level dedupe (independent of event name), handle refunds/cancellations/quantity, keep HMAC/UA/rate-limit risk documented, and gate auto-onboarding secret separately.
6. After shadow clean, gate reconciliation writes behind a feature flag/manual approval with audit logging; keep a rollback plan and in-flight grace window (`inventoryHolds` TTL assumption ~35 min).
7. If API access is unavailable on the current Kajabi plan: treat webhook-only as interim risk-accepted only with explicit Dee sign-off, mandatory periodic independent ledger/export check, and alerting on unmatched/404/429/duplicate events; still fix event dedupe and canonical mapping. Do not call shadow complete.

## Exact next decision for Dee

**Dee decision needed:** authorize the recommended hybrid path — confirm the current Kajabi plan/API availability, provide a read-only API credential/export (owner: Dee via secure path; no value in chat) and approve building the canonical numeric-offer crosswalk + read-only API reconciliation shadow for the 15 instructors (and the separate `stored-limit` capacity field/backfill) before any platform writes. If API access is not available, explicitly accept webhook-only as interim with the listed guardrails.

## Step 169 update (2026-12-29): approved crosswalk A validation

Dee approved Option A for canonical offer mapping (numeric `offer.id` canonical + verified 15-offer crosswalk). The shadow comparator now implements the locally testable contract while keeping the fixture synthetic-only:

- `OfferCrosswalkRow` requires canonical numeric `kajabiOfferId`, public-token alias `publicOfferToken`, instructor + mentorship type, explicit `billingModel` (`one_time`/`subscription`), and verification metadata (`documented`, `synthetic_fixture`, or `verified_export` with `source`/`verifierRef`/`verifiedAt`).
- `validateOfferCrosswalkRow` and `resolveOfferMappings` reject placeholders, non-numeric canonical ids, non-token aliases, unknown billing models, stale/retired/unknown status, invalid verification metadata, and canonical/token/billing conflicts. Invalid rows fail closed and mappings/public URLs referencing rejected rows do not silently fall back to token-only routing.
- Numeric mapping rows require a valid crosswalk row; mapping rows whose billing model disagrees with their crosswalk are conflicts. Multiple active tokens for one canonical numeric identity are preserved as aliases and flagged/combined through the existing alias pool (no fabricated offer data).
- Added regression tests for stale/placeholder rejection, numeric-without-crosswalk fail-closed, canonical billing conflict, mapping/crosswalk billing mismatch, and verified-export metadata. Fixture remains explicitly synthetic (`synthetic_fixture`) except the single documented `ADNkiMXF -> 2149759054` repo crosswalk.
- **External blocker (unchanged):** approved read-only 15-offer export/verification by Dee/coordinator + platform/Kajabi ops (numeric `offer.id` ↔ public token ↔ instructor slug ↔ type ↔ billing model with source/export timestamp/verifier) is still required before replacing fixture crosswalks or writing live mappings. Backfill into `kajabiOfferMappings` must be a separate reviewed migration/import with dry-run, audit, and rollback; no production schema/mapping writes and no invented real mappings were made.
