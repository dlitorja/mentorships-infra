# Tech Queue #59 — Kajabi webhook-led inventory sync shadow / alert-only

**Date:** 2026-12-18 (~23:30Z update)
**Lane/session:** `ses_work_kajabi_inventory_sync_20261218` on `opencode-test-kajabi-inventory-sync`
**Status:** IN PROGRESS — webhook-led shadow/alert-only design/prototype. **Not DONE.** Pending PR #1324 review/merge and follow-up decisions.
**Scope authority:** Dispatch prompt only. `/tmp/opencode/lane-tracking-latest.md` has no detailed Tech Queue #59 acceptance criteria; no criteria beyond the prompt were found. No requirements invented beyond webhook-led shadow/alert-only.

## Dee decision and constraints

- **Dee decision:** API reconciliation + webhook would be ideal, but **NO Kajabi plan upgrade and NO Public API add-on**. Do not spend on Kajabi; move to own infra long-term.
- Therefore this pass implements a **webhook-led sync prototype in shadow/alert-only form** with no API dependency:
  - no platform/Convex/production writes;
  - no Kajabi writes or vendor spend;
  - no live alerts/notifications or webhook changes;
  - no plan/API purchase, no merge, no staging→main promotion, no DNS/Vercel changes;
  - no live credentials used; all limits/events/availability/emails are synthetic fixture samples.
- Existing PR **#1324** (`feat/kajabi-inventory-sync-shadow`, base `staging`) is preserved and updated; existing comparator/code/tests are kept; review findings on the prior commit were fixed in a separate commit (see below).
- Live read-only access remains unavailable in this fork (no Kajabi/Convex read credentials). Owner for live verification/access: **Dee/coordinator**.

## Repo evidence and assumptions

| Topic | Evidence found | Assumption / design response |
| --- | --- | --- |
| Webhook vs email path conflict | `apps/marketing/app/api/webhooks/kajabi/route.ts` + `docs/post-merge/kajabi-webhook-security.md` implement/document webhook inventory decrement; `docs/runbooks/kajabi-purchase-inbox.md` and `apps/platform/inngest/functions/kajabi-inbox-sync.ts` state the current Kajabi plan does not expose webhook URLs and rely on hourly Resend inbox polling + admin approval | Confirm current plan webhook availability with Dee. Shadow engine accepts normalized webhook events and can also ingest email/manual evidence; it does not assume live webhook delivery. Email path is an onboarding review queue, not a real-time inventory ledger. |
| Webhook auth/limits | `docs/post-merge/kajabi-webhook-security.md`: User-Agent forgeable, no HMAC; 10 req/60s per-IP; 100/h long policy declared but not wired | Shadow is alert-only. Any future write path should keep rate-limit/alerting, fix event dedupe, and preferably add stronger authenticity if Kajabi supports it. |
| Existing purchase-id risk | `route.ts` builds `purchaseId = ["kajabi", event.event, offerId, transactionId, email]`; onboarding comment notes Kajabi can send `purchase.created` + `payment.succeeded` for one payment; inventory `applyInventoryChange` dedupes per `purchaseId` | Proposed shadow identity uses transaction/payment aliases independent of event name, links aliases, and collapses duplicates/conflicts. Existing route is **not modified** in this shadow prototype. |
| Canonical offer ID inconsistency | `kajabiOfferMappings.offerId` keyed by webhook `event.offer.id`; legacy SQL stores public tokens (`ADNkiMXF`); runbook documents numeric `2149759054` for public offer `ADNkiMXF` missing from mappings | Canonical = Kajabi internal numeric `offer.id`; public token is an alias via crosswalk; token-keyed rows flagged `mapping_key_not_canonical`; missing/conflicting aliases never guessed. |
| Stored limit/capacity absent | `convex/lib/inventory.ts` D-1: `oneOnOneInventory`/`groupInventory` are remaining sellable, not capacity; no stored-limit field exists in platform schema | Shadow consumes explicit stored-limit snapshots (`StoredLimitSnapshot`, latest `effectiveAt`, source/verification) and flags superseded/conflicting/invalid/mismatched limits. Fixture uses `fixture_synthetic` limits; live source is a Dee/ops decision. |
| Public checkout JSON (no API add-on) | Read-only tracking Step 28 audit used `GET https://home.huckleberry.art/api/offers/<token>/checkout?source=embedded` for all 15 public offers and saw `offer.status`, `offer.quantity_remaining`, `price.amount/type`, subscription interval | Public checkout availability can be read without Public API add-on/credentials. It is point-in-time, undocumented/contract-unverified, and not a purchase ledger. Shadow parses/compares it; tests use synthetic snapshots, no network calls. |
| Purchase email evidence | `docs/runbooks/kajabi-purchase-inbox.md`, `apps/platform/lib/kajabi/parse-purchase-email.ts`, `convex/kajabiPurchaseInbox.ts`: parser extracts offer title, derived purchase type, instructor name prefix, student name/email, Kajabi Purchase ID, contact ID; Resend retention 30 days; admin approval queue; conflicts kept on duplicate purchase id claims | Email serves as supporting audit/evidence only. It lacks numeric offer id, transaction id, amount, refund/cancel lifecycle, subscription/renewal details, quantity/line items; matching to ledger only works when ledger stores the same Kajabi Purchase ID. Gaps are explicit in audit report. |
| Platform-native checkout/manual edits | `convex/lib/inventory.ts` holds/consume/release; admin inventory edits; `inventoryChangeLog` | Shadow expected counts isolate Kajabi events + explicit manual adjustments; platform-native checkout/holds are a follow-up reconciliation input. Fixture platform spots are synthetic samples. |
| 15-instructor roster | Tracking Step 28 read-only audit lists 15 current public instructors/tokens (14 subscription, Jeszika Le Vye one-time) and historical remaining counts; old HUC-46 fixture had a different historical 14+stale cohort | New fixture uses the 15 current public slugs/tokens/cadence as shape reference, with **synthetic** limits/spots/events/availability/emails; not a live inventory snapshot. Old comparator fixture preserved for review history. |

## Webhook-led shadow design implemented

Files:
- `packages/db/src/lib/kajabiInventoryShadow.ts` — existing pure canonical mapping/ledger/comparator (review fixes + exported helpers reused here).
- `packages/db/src/lib/kajabiWebhookInventoryShadow.ts` — new pure webhook-led shadow engine, stored-limit resolver, public-availability parser/comparator/read-plan, email audit, dry-run alert contract, harness. Imports only `node:crypto` for deterministic fingerprints and pure comparator helpers; no fetch/network/db/write APIs.
- `packages/db/src/lib/fixtures/kajabiWebhookInventoryShadow.fixture.json` — clearly labelled synthetic 15-instructor/edge-case fixture.
- `packages/db/src/lib/kajabiInventoryShadow.test.ts` — now 20 tests (prior 16 + 4 review regression tests).
- `packages/db/src/lib/kajabiWebhookInventoryShadow.test.ts` — 19 tests covering fixture + edge cases.
- `docs/plans/2026-12-18-kajabi-webhook-led-inventory-shadow.md` — this document.

### 1. Canonical offer mapping + stored quantity limit

- `resolveOfferMappings` (shared with comparator) resolves canonical numeric `offer.id`, public token aliases, checkout URL-only fallbacks, legacy/placeholder handling, multiple active aliases, conflicts.
- `resolveStoredLimits(instructors, snapshots, resolution)`:
  - validates non-negative integer limits and ISO `effectiveAt`;
  - chooses latest snapshot per target; older snapshots flag `stored_limit_superseded_snapshot`;
  - same-timestamp conflicting limits mark value unusable + `stored_limit_conflicting_snapshots`;
  - optional snapshot `canonicalOfferId` is checked against mapping canonical (`stored_limit_offer_mismatch`);
  - missing mapping/limit flags (`stored_limit_without_mapping`, `stored_limit_missing`);
  - fallback to `instructor.storedLimit` marked `instructor_snapshot` low confidence.
- Source options modeled: `manual_config_snapshot` (high), `fixture_synthetic` (medium), `legacy_sql_snapshot` / `instructor_snapshot` (low). No schema/table writes; future production source needs explicit decision (e.g. stored capacity field or admin-maintained snapshot).

### 2. Purchase-ID idempotency

- `eventId` delivery idempotency: first event id wins; exact replay `duplicate_ignored`/`duplicate_event_delivery`; same id with changed semantics `conflict_ignored`/`event_id_payload_conflict`.
- Purchase identity aliases:
  - `txn:<transactionId>` and `pay:<paymentTransactionId>` aliases are indexed and linked; either alias matches the same tracked purchase;
  - no transaction/payment id falls back to SHA-256 of normalized offer/quantity/subscription/purchase-id/email-hash payload, flagged `missing_transaction_identity_low_confidence`;
  - duplicate event types (`purchase.created` + `payment.succeeded` + `order.created`) for one identity collapse to one purchase (`duplicate_purchase_event_collapsed`);
  - conflicting target/quantity/subscription on same identity are `conflict_ignored` with explicit flags, never applied.
- Subscription renewals with an active `subscriptionId` are recorded as non-seat transactions (`recorded_no_seat`) and return `applied_no_change`/`would_skip_renewal` without changing sold count; a first-seen renewal without prior initial purchase is flagged.
- **Existing `route.ts` is untouched in this shadow PR**; the proposed production fix would replace event-name-bearing `purchaseId` with this transaction/payment identity model and add lifecycle event support in a separately reviewed change.

### 3. Webhook decrement/update logic (pure simulation)

- State per target: `storedLimit`, `sold`, `remaining = storedLimit - sold`, `platformSpots`, `drift = platformSpots - remaining`, active subscription ids, mapping/state flags.
- Outcomes include before/after sold and remaining, `simulatedPlatformAction`, flags, evidence refs, `dryRun: true`, `wrotePlatform: false`, `wroteKajabi: false`.
- Purchase:
  - one-time/unknown: sold += quantity (validated positive int; `order.created` flagged `order_created_treated_as_paid_assumption`, matching existing route behavior);
  - subscription: first active `subscriptionId` consumes one seat; same active subscription transaction is renewal/no seat; missing subscription id flags; cancel/refund releases; a paid event after cancel flags `subscription_after_cancel_requires_review` and does not silently consume (manual review).
  - if `sold > storedLimit` or remaining < 0: expected ledger still reflects the paid purchase, flags `oversold_beyond_limit` + `webhook_would_reject_insufficient_inventory`, simulated action `would_reject_insufficient` (current webhook would reject `Insufficient inventory` 400).
- Refund/cancel:
  - full refund/cancel matching an active purchase/seat releases sold exactly once (`would_increment`);
  - duplicate refund/cancel id or replay returns duplicate ignored;
  - partial refund never auto-releases inventory: `flagged_no_change` + `partial_refund_requires_manual_review` + `partial_refund_no_inventory_change`;
  - orphan refund/cancel (no matching purchase) returns `orphan_flagged` with `orphan_refund`/`orphan_cancel`;
  - refund of a non-seat renewal returns `flagged_no_change`/`refund_non_seat_transaction`.
- Manual events:
  - `limit_set`: validates integer >=0, idempotent `adjustmentId`; sets limit and recomputes remaining; flags `manual_limit_changed`, `limit_below_sold_units`/`oversold_beyond_limit` when limit < sold;
  - `sold_correction`: idempotent `correctionId`; validates non-zero integer and non-negative resulting sold; flags `manual_sold_correction`; used for approved missed-purchase/seat-release/evidence-backed corrections; no purchase record mutation beyond sold total.
- Unknown/ambiguous offer event: `unmapped_offer` + `would_reject_unmapped`/`ambiguous_offer_mapping`, no state change.
- Exact event-id replay on purchase returns duplicate_ignored with target null; idempotent at engine level.

### 4. Public checkout availability / remaining-count check (no API add-on)

- `buildPublicCheckoutReadPlan(targets)` produces credential-free, write=false GET requests to `https://home.huckleberry.art/api/offers/<token>/checkout?source=embedded`; placeholder/non-public tokens skipped.
- `parsePublicCheckoutAvailabilityResponse(...)` parses documented fields from `offer.status`, `offer.quantity_remaining`, `price.type` / `price_type` into a snapshot (status available/sold_out/unavailable/unknown, quantityRemaining, priceType one_time/subscription/unknown). Pure function; tests use synthetic JSON.
- `comparePublicAvailabilityToLedger` picks latest snapshot per target/token and reports:
  - remaining delta vs expected ledger remaining (`public_checkout_remaining_drift`);
  - status mismatch (`sold_out` with >0 or `available` with 0 → `public_checkout_status_mismatch`);
  - price type mismatch vs mapping billing model (`public_checkout_price_type_mismatch`);
  - missing snapshot (`public_checkout_missing`), unmatched/ambiguous/mismatched token (`public_checkout_unmatched_offer`/`public_checkout_ambiguous_offer`/`public_checkout_target_mismatch`), unknown remaining/status, future timestamp, superseded snapshot.
- No live fetch is performed in prototype/tests; public checkout is point-in-time, not history/refund/subscription truth. Live read-only validation owner: Dee/coordinator.

### 5. Purchase-email / ledger audit design

- `auditPurchaseEmails({emails, purchaseRecords})` matches parsed email evidence to ledger purchase records by `kajabiPurchaseId` when ledger stores it; reports:
  - matched/unmatched/ambiguous, duplicate purchase IDs/conflict rows, unparseable/skipped emails, non-seat transaction matches;
  - flags: `email_unmatched_purchase_id`, `email_missing_purchase_id`, `duplicate_email_purchase_id`, `email_conflict_duplicate_purchase_id`, `email_conflict_marker_present`, `email_missing_offer_fields`, `email_unparseable_or_skipped`.
- Field coverage explicitly distinguishes:
  - **Available from email:** Resend email id, received timestamp, subject, offer title free text, derived purchase type, instructor name prefix, student email hash (admin-only/raw not logged), Kajabi Purchase ID/contact ID when template provides, raw body in existing admin queue;
  - **Not available from email:** numeric Kajabi offer ID, transaction/payment ID, price/amount/currency/line items, quantity, refund/partial refund/cancellation/chargeback events, subscription id/renewal cadence, guaranteed delivery beyond Resend 30-day retention, authenticity (forwards/user-writable).
- Audit trail fields exist on every outcome (`eventId`, kind, source, status, target/canonical identity, quantity, sold/remaining before/after, flags, simulated action, evidenceRefs, actorRef/reason/occurredAt, `wrotePlatform:false`, `wroteKajabi:false`), plus summary counts/eventIds/evidenceRefs. No raw student email or seller PII is emitted; fixture uses hashes and synthetic contact refs.

### 6. Manual limit/refund handling

- Idempotent IDs: `eventId` (all), `refundId`, `cancelId`, `adjustmentId` (limit set), `correctionId` (sold correction); duplicate IDs with same semantics ignored, different semantics conflict-flagged.
- Full refund/cancel releases exactly once; duplicate/lifecycle transitions idempotent; partial refunds require manual review (no auto release); orphan refunds/cancels flagged; subscription cancel releases active seat; renewal after cancel requires review; manual limit set/correction validated and flagged if they produce negative remaining/oversold or invalid deltas.
- Edge cases in fixture: duplicate event delivery, duplicate event types same transaction, subscription renewals, orphan refund, full refund + duplicate refund id, cancel + duplicate cancel id, partial refund, manual sold correction + duplicate, manual limit raise + duplicate, one-time quantity oversold, unmapped offer, stale/legacy mapping aliases, missing public snapshot, unmatched public token, email conflict/unmatched/missing ID/skipped.

### 7. Drift alerts (alert-only shadow contract / dry-run logging)

- `runWebhookInventoryShadow` returns `alerts` (`ShadowAlertEnvelope[]`) and `alertLog` (`mode: "dry_run_shadow_only"`, `delivered: false`, `liveSends: 0`). Every alert has:
  - `schemaVersion: "kajabi-inventory-shadow-alert/v1"`, `alertType`, `severity` (warning/critical), deterministic `dedupeKey`, `dryRun: true`, `deliveryMode: "dry_run"`, `liveSend: false`, `generatedFor`, `source`, target/canonical identity, expected/platform/public values, `driftAmount`, sorted `flags`, `eventIds`, `evidenceRefs`, `recommendedAction: "review_only_no_write"`, `message`.
- Alert types:
  - `kajabi_inventory_drift` — platform spots vs ledger expected (critical if negative remaining, platform 0 vs expected >0, or |delta| >=2; else warning);
  - `kajabi_public_checkout_drift` — public checkout remaining/status/price mismatch;
  - `kajabi_ledger_event_anomaly` — orphan refund/cancel, conflict, invalid, unmapped, partial refund, oversold, subscription-after-cancel/renewal review, quantity/event conflicts;
  - `kajabi_mapping_exception` — missing mapping/conflict;
  - `kajabi_email_audit_exception` — unmatched/ambiguous/conflicting/missing-ID/unparseable email evidence.
- No network/send target exists in module; `alertLog` entries carry `delivered:false`, `liveSend:false`. Wiring to a real channel is a separate approved follow-up; this prototype never sends or writes.

## Fixture and test evidence

Commands verified in `/tmp/opencode/kajabi-inventory-shadow`:
- `pnpm exec tsc -p packages/db/tsconfig.json --noEmit` → pass (actual package source typecheck; root `pnpm typecheck` does not traverse package references).
- `pnpm test:unit --run packages/db/src/lib/kajabiWebhookInventoryShadow.test.ts packages/db/src/lib/kajabiInventoryShadow.test.ts` → **39/39 pass** (20 comparator + 19 webhook-led).

Synthetic 15-instructor fixture results (not live):
- 15 target rows; canonical numeric mappings resolved 15/15; stored limits resolved 15/15 (one superseded fixture snapshot for amanda); ledger sold/remaining summarized above; drift rows `jeszika-le-vye` (expected −1 vs platform 0, oversold/insufficient simulation) and `nino-vecia` (expected 2 vs platform 3, missed decrement drift).
- 33 events processed: 20 applied, 4 applied-no-change (subscription renewals), 6 duplicate ignored (exact replay, duplicate event types, duplicate refund/cancel/limit/correction ids), 1 flagged no-change (partial refund), 1 orphan flagged, 1 unmapped; 0 conflicts/invalid in fixture (covered by unit tests).
- Public availability: 15 expected targets, 14 matched, 3 remaining drifts (`andrea-sipl`, `jeszika-le-vye`, `nino-vecia`), 2 status mismatches, 1 missing (`rakasa`), 1 unmatched token (`unknownPublicToken`).
- Purchase email audit: 10 emails, 9 parsed, 1 skipped, 7 matched, 2 unmatched (missing purchase ID/unmatched ID), 1 duplicate purchase ID pair (2 conflict rows).
- Alerts (dry-run only): 14 total — 2 inventory drift (1 critical, 1 warning), 3 public checkout drift (critical), 4 ledger event anomalies, 5 email audit exceptions; 0 live sends/delivered; safety counters all zero.
- PII-minimized output: fixture email hashes/raw email strings do not appear in result JSON; no network/db/write imports or calls in module.

Prior PR review findings fixed in commit `7e47753`:
- `ResolvedOffer.flags` typed as `Set<MappingFlag>` (actual package typecheck now run/verified).
- Subscription refund no longer inflates spots; only transactions that contributed a seat are collapsed.
- Merged crosswalk rows preserve all public aliases; conflicting canonical identities are rejected/flagged; `pickResolvedOffer` treats conflict aliases as ambiguous.
- Rows with any mapping conflict (not only primary) are `unknown`.

## Updated decision / recommendation under Dee constraint (no API add-on)

| Approach under no-add-on constraint | Correctness/coverage | Latency/freshness | Idempotency/recovery | Cost/risk |
| --- | --- | --- | --- | --- |
| Webhook-only (current style) | Low/medium: only delivered purchase-ish events; refunds/cancels/subscriptions not handled; event-name dedupe bug can double decrement; missing mapping 404 | Seconds when available; plan/webhook availability in doubt per runbook conflict | Poor: no drift detection/recovery; event-name duplicate risk | Build low but risk high; still needs transaction identity + canonical mapping + manual/email audit |
| Webhook-led + public checkout + email audit + manual adjustments (this prototype, shadow/alert-only) | Medium-good within no-API limits: deterministic state machine covers duplicates/refunds/cancels/subscriptions/manual transitions; public checkout gives point-in-time independent remaining check; email gives purchase-ID evidence/gaps; cannot see API-only history/lifecycle events | Seconds if webhook delivered; public checkout checked on schedule/manual; email hourly/admin review | Good idempotency in proposed handler; drift alerts; recovery via manual correction/adjustment/evidence; no API backfill | No vendor spend; pure prototype effort; remaining risks: webhook auth/plan availability, public checkout not a contract/history, email gaps/retention, stored-limit source/manual ops |
| API reconciliation | Highest correctness/coverage/backfill | Poll cadence + webhook fast path | Best automatic recovery | Requires API add-on/plan upgrade — **excluded by Dee decision** |

**Recommendation under Dee constraint:** proceed with the **webhook-led shadow/alert-only engine** as the no-add-on design, with public checkout checks, purchase-email audit, and explicit manual adjustments as evidence/reconciliation aids. Do **not** enable writes or alerts live yet; first address the blockers/follow-ups below and run shadow against real read-only data if access is provided.

## Blockers, risks, follow-ups

1. **Live read-only data unavailable in this fork** — no Kajabi/Convex read credential/session; all 15-fixture values synthetic except roster/token/cadence shape from tracking Step 28 and documented `ADNkiMXF -> 2149759054` crosswalk. Owner: **Dee/coordinator**. Needed: read-only access or approved fixture export for real 15-instructor shadow run.
2. **Webhook plan availability conflict** — repo docs disagree on whether current Kajabi plan exposes webhooks (route/security docs vs purchase-inbox runbook/inbox code). Owner: **Dee/coordinator**; confirm before any live webhook dependence. If unavailable, use email/public checkout/manual evidence path and note coverage gaps.
3. **Existing webhook route not changed** — production route still has event-name-bearing `purchaseId`, only 3 event types, no refund/cancel/subscription/manual handler, forgeable UA/no HMAC, long rate-limit unwired. Follow-up separate reviewed PR (not this shadow PR) needed to adopt identity/lifecycle logic if approved.
4. **Stored limit source/schema absent** — platform stores remaining sellable, not capacity; need explicit stored-limit source (admin snapshot/field/migration decision) before trusting `storedLimit - sold`. Owner: **Dee/coordinator** + platform follow-up.
5. **Public checkout contract not guaranteed** — endpoint is undocumented/point-in-time; could change/rate-limit/CORS; no history or refund/subscription truth. Validate read-only later and treat only as drift signal, never sole write authority.
6. **Email evidence gaps** — no numeric offer id/transaction id/amount/quantity/refund/cancel/subscription; Resend 30-day retention; forwarded mail forgeable; conflict handling exists. Keep as audit evidence; do not use as sole inventory write trigger.
7. **Platform-native checkout/manual edits** — expected formula currently isolates Kajabi events + explicit manual adjustments; future reconciliation must include platform-native checkout/holds/seat releases and admin edits (or baseline capacity).
8. **Alert delivery and production wiring not implemented** — dry-run contract/log only; no live sends. Wiring requires separate approval after shadow validation.
9. **No API reconciliation** — excluded by Dee decision (no plan upgrade/Public API add-on); revisit only if plan changes or own-infra migration happens.

## Exact next decision for Dee

**Dee decision needed:** confirm whether the current Kajabi plan exposes webhook delivery (and provide approved read-only access/fixture export for a real 15-instructor shadow run) and approve the stored-limit source (manual capacity snapshot vs explicit capacity field). If confirmed, authorize a separate reviewed implementation PR to add transaction/payment identity idempotency + refund/cancel/subscription/manual limit+crosswalk handling to the production webhook path — still shadow/alert-only first, no API add-on, no writes until shadow passes review.

## Step 169 update (2026-12-29): approved stored-limit A + webhook A staging design

Dee approved effective-dated capacity snapshots + adjustment semantics and webhook fail-closed staging design. This PR remains shadow/alert-only and staging-only; no production schema, secret, endpoint, or vendor provisioning was performed.

### Stored-limit A (implemented in shadow engine)

- `StoredLimitSnapshot` validates strict ISO `effectiveAt` (timezone required), non-negative integer `storedLimit`, non-empty optional `version`/`actorRef`/`approvalRef`/`approvedBy` metadata, strict ISO `approvedAt` when present, and numeric `canonicalOfferId` when present (invalid/mismatched canonical fails closed to `storedLimit: null` with flags). Resolution surfaces `version`, `actorRef`, `approvalRef`, `effectiveAt`, and `source` on target state.
- Existing semantics preserved: latest snapshot at/before `asOf` wins, superseded snapshots flagged, same-timestamp conflicts unusable, future snapshots ignored against `asOf`, missing mapping/limit flagged.
- New `capacity_adjustment` event kind adds the approved adjustment term:
  `expectedRemaining = storedLimit - netEligiblePurchases + capacityAdjustment`.
  Supported kinds: `platform_native_checkout`, `platform_hold`, `hold_release`, `seat_release`, `manual_edit`, `manual_adjustment`. Signed integer non-zero deltas apply idempotently via `capacityAdjustmentId`/`adjustmentId` (duplicate/conflict handled like other manual ids); manual kinds require `actorRef` + `reason`; adjustments dated before the selected snapshot `effectiveAt` are flagged stale/no-op; future adjustments are filtered by `asOf`; negative remaining flags oversold.
- **External/owner blocker:** actual capacity source values, `version`/actor/approval owners, and the production widen-migration/backfill/dry-run/rollback plan require Dee/platform/ops approval. No production schema change or backfill was made; fixture limits remain synthetic.

### Webhook A (feature-gated staging guard, default off)

- Added `apps/marketing/lib/kajabi-webhook-staging.ts` and feature flag `KAJABI_WEBHOOK_HARDENING_MODE` (`off` default / `shadow` / `enforce`). Default `off` preserves existing route/onboarding/tests.
- When enabled, all write paths require: shared secret (`KAJABI_WEBHOOK_SECRET`, >=16 chars, header `x-kajabi-webhook-secret` or query `secret`), source IP/CIDR allowlist (`KAJABI_WEBHOOK_ALLOWED_IPS`), Kajabi User-Agent, and vendor HMAC verification (`KAJABI_WEBHOOK_HMAC_SECRET` + signature header, default `x-kajabi-signature`). Missing HMAC config fails closed with 503 unless explicit risk acceptance `KAJABI_WEBHOOK_HMAC_UNAVAILABLE_ACKNOWLEDGED=1` is set; missing/wrong secret returns 401; source rejection 403.
- `shadow` mode returns 202 shadow-only with zero Convex inventory/onboarding writes. In `enforce` mode purchase events remain on the existing path but use transaction/payment-based identity independent of event name (`kajabi:txn:` / `kajabi:pay:`) for transaction-level dedupe; refund/cancel/subscription/manual lifecycle events are shadow-only 202 with no writes, and unknown events are ignored.
- `apps/marketing/lib/ratelimit.ts` now applies both the webhook short window (10/60s) and long window (100/1h) rather than only the short limiter; 429 `Retry-After` reflects the failing window.
- Tests cover config parsing, IP/CIDR allowlist, shared-secret/HMAC timing-safe validation, fail-closed cases, lifecycle dispositions, hardened identity dedupe, and route shadow/lifecycle behavior. No secrets or endpoints were provisioned.
- **External blockers:** current Kajabi plan webhook availability remains conflicting in repo docs; vendor HMAC signing capability/signature format/header cannot be verified locally; approved staging secret/allowlist/HMAC operator provisioning and a safe synthetic-event window require Dee/security/marketing approval. Until then keep flag `off`; do not treat webhook as correctness boundary.

### Step 169 review fixes (2026-12-29)

- Invalid nonempty `KAJABI_WEBHOOK_HARDENING_MODE` now fails closed (503) instead of falling back to legacy writes.
- Enforce mode passes legacy event-name/email-bearing inventory keys as `legacyPurchaseIds` to `inventory/apply`; the Convex mutation checks both new and legacy keys atomically in one transaction so switching modes cannot double-decrement an existing purchase.
- Stored-limit canonical offer validation accepts any active canonical offer in a multi-offer target pool rather than only the display primary.
- Capacity adjustment stale check uses the original snapshot baseline effective time (not an advanced `limit_set` time), so hold/adjustment replay order cannot drop outstanding holds.
- Applied `limit_set` replaces actor/version/approval metadata from the old snapshot (or clears when not supplied).
- Hardened identity now stores transaction+payment alias pairs in the additive `kajabiPurchaseAliases` table (indexed `by_alias`) and checks them atomically within `applyInventoryChange`, so a payment-only follow-up dedupes against an earlier transaction+payment purchase without scanning history. Existing legacy keys bridge into the alias table on first hardened replay. The table is additive/no backfill; it deploys only with the staging Convex deploy workflow (no production deploy performed in this task) and can be dropped in rollback without affecting existing inventory rows. Future public checkout snapshots are filtered by `asOf` before latest-snapshot selection.
