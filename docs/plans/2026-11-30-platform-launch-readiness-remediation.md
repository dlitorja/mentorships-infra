# Launch-readiness remediation — apps/platform payments + onboarding

**Status:** assessment complete, plan draft for approval. No production code changed.
**Date:** 2026-11-30
**Assessed input:** `launch-readiness-2026-11-30.md` (external audit of `origin/main` @ `94339d1`, PR #1093)
**Re-verified against:** `origin/main` @ `94339d1` (unchanged since the audit)
**Scope:** `apps/platform` purchase → fulfilment → onboarding → refund path, plus the deploy/env gate that protects it. `apps/web`, Kajabi import, Daily.co video, and the Cloudflare Worker are out of scope except where they hold payment env vars.
**Related:** *Native Payments, Renewal, Zero-Touch Onboarding* (`2026-11-25-…`, draft) — the seven-PR arc this closes out; *Platform Consolidation + Kajabi Exit* (`2026-10-26-…`, draft) — the domain cutover this gates on. Both are working-tree drafts and are linked by name until committed.

---

## 0.1 Parked decisions — resume here

**Parked on 2026-12-01** by request: money correctness (W1) is being implemented first, and these are deliberately deferred. Tick them off here; do not re-derive them.

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| P-1 | Pack renewal window: 0 / 7 / **14** / 30 days | 14 days (a constant in two files) | W1c, W2 |
| P-2 | **Second Convex project for staging** — create one? | Required; without it staging writes to production data | W7 Phase 0 |
| P-3 | Staging hostname | `staging.mentorships.huckleberry.art` | W7 Phase 0 |
| P-4 | DNS / domain-move owner (Cloudflare?) | Operator confirms | W7 Phases 1–2 |
| P-5 | Cutover window + customer comms channel | Pick a low-traffic 30-minute window | W7 Phase 2 |
| P-6 | Confirm `dev.` becomes a permanent 301 → production | Yes (never serve test creds on a customer bookmark) | W7 Phase 2 |
| P-7 | ~~`PAYPAL_WEBHOOK_ID` live verification~~ **RESOLVED 2026-12-02** — Live webhook created and id updated in the Worker + Vercel | — | P0-4 |
| P-11 | **Create live Stripe keys + a live webhook endpoint in `acct_1SbMQzPDfvNtCoOW`**; Production env only | Required before cutover; none exist today | cutover |
| P-8 | Clerk Pro + 90-day session lifetime | Buy Pro; set 90 days after upgrade | D-7 |
| P-9 | Discord `ALERT_WEBHOOK_URL` (Production + Staging secrets) | Create channel + webhook, add in Vercel, redeploy | W6 |
| P-10 | Marketing route redirect map | Build before removing the marketing project | W7 Phase 3 |

Full detail for P-2…P-6 and P-10: [`docs/runbooks/environment-cutover.md`](../runbooks/environment-cutover.md) §5.

---

### 0.2 Post-merge verification — 2026-12-02

- **W1 money correctness merged (#1094, `de662d4e`) and verified live.** All four acceptance tests passed on `dev.`: PayPal double-submit partial refund (one refund, one receipt, one webhook), capture replay after refund (order stays `refunded`, no new pack/seat), Stripe 50 % promo (charged = order = payment = email = $10), and two $10 partials with duplicate `charge.refunded` deliveries (exactly two receipts, total stays $20). PayPal used live money, fully refunded; Stripe ran in test mode.
- **P0-4 resolved.** The Live PayPal app had zero webhooks, so the stored id could not have been valid. A Live webhook was created and `PAYPAL_WEBHOOK_ID` updated in the Worker and Vercel `Production` + `Preview`; `/api/health/paypal` reports healthy/live. Follow-ups: the Worker stores a single id, so sandbox deliveries now fail Worker verification (dual-id support is a follow-up), and P1-12 (health verifies the id belongs to the configured mode) remains open.
- **Stripe test repointed (option b).** New sandbox `acct_1SbMRJA4l1a5LDm7` under live `acct_1SbMQzPDfvNtCoOW`; new test keys + webhook endpoint `we_1Td9D7A4l1a5LDm7vCnYgsIJ`; Vercel Production + Preview updated and redeployed; test catalog recreated (old `stripePriceId` values pointed at the old sandbox, as predicted). **Live keys still do not exist** — P-11.
- **P1-2 confirmed and fixed.** An unlisted-but-active instructor's checkout failed at product load, because checkout resolved the instructor through the public (listed-only) query. `getCheckoutInstructorBySlug` now resolves unlisted instructors and reports `available` from `isActive`; the new `getPurchasableProductById` enforces the instructor's `isActive`/deleted state at checkout. `getPublicProductById` stays product-only so a paid order still fulfils if an instructor is deactivated mid-flight (the product snapshot is W4). `isListed` never gates a sale.
- **Health sub-paths made public.** `/api/health(.*)` is now in the proxy's public matcher (and excluded from rate limiting) so monitoring can reach `/api/health/stripe` and `/api/health/paypal`. They expose mode and endpoint counts, never URLs or secrets.
- **Cleanup.** 28 unpaid pending orders cancelled; test packs deactivated; inventory 1:1 = 6; dev remains on live PayPal + Stripe test (new sandbox).
- **P1-2 verified live (addendum, 7:37–7:43 PM).** With Peter Active + Unlisted and a temporary active pack, guest checkout loaded (no "Failed to load products"), purchased, fulfilled, emailed, and refunded correctly. Negative states: inactive pack → "No products available"; profile 404; absent from the directory. Cleanup restored inventory 6 / Students 7/10.
- **Dual PayPal webhook id (follow-up).** `PAYPAL_WEBHOOK_ID_LIVE` / `_SANDBOX` now select by `PAYPAL_MODE` in the platform package, the edge Worker, and `/api/health/paypal`; the single `PAYPAL_WEBHOOK_ID` remains a fallback. The operator must add both secrets in Vercel and the Worker and redeploy.
- **P1-12 and the directory badge done (this PR).** `/api/health/paypal` now verifies `PAYPAL_WEBHOOK_ID` against `PAYPAL_MODE` (PayPal returns 404 for an id from the other mode) and reports `webhook_missing`, `webhook_not_verified`, or `not_found_in_mode` instead of a false healthy. The public directory now includes listed-but-inactive instructors with `available: false` and an "UNAVAILABLE" badge, sorted after available instructors, instead of hiding them.

## 0. Verdict

The external audit is **substantially correct**. Of its 25 findings (7 P0, 12 P1, 6 P2), 21 are code-verifiable and I re-verified **all 21 at line level — all accurate**. The other four are operator or product decisions (P0-4, P1-6, P1-8, P2-5). One claim in the audit's own repo-state section no longer applies to this checkout (§1). I also found **two additional money-correctness defects** the audit missed (A2, A3), plus one semantic contradiction that changes the P0-1 design (A1).

Launch is blocked by six independent failure classes, in this order of risk:

1. **Oversell** — inventory is decremented *after* pack + seat creation, with no hold at checkout (P0-1).
2. **Fulfilment is neither atomic nor recoverable** — a paid order can end with no pack, and the PayPal retry dead-ends at `DUPLICATE_INVOICE_ID` (P0-7).
3. **Money can move twice** — the platform PayPal refund sends no `PayPal-Request-Id` (P0-2).
4. **Order state has no terminal guards** — a refunded order can be re-completed to `paid` (P0-5).
5. **A dev deployment accepts forged PayPal events** — the bypass has no shared key (P0-3), and `PAYPAL_WEBHOOK_ID`'s live-ness is unverified (P0-4).
6. **There is no staging gate** — every merge to `main` deploys to the environment that will serve real buyers (P0-6).

Nothing here is architecturally hard. The expensive item is P0-1/P0-7 (state-machine work), not any single bug. **Estimated launch-gate effort: ~35.5 engineer-days implementation+test, ~46 with the mandatory review cycles — 9–10 calendar weeks with one engineer, 5.5–6.5 with two.** Full P0+P1+P2 scope: ~47 engineer-days / ~61 with review churn. Operator/dashboard work adds 2–3 calendar-bound days that no agent can do.

---

## 1. Baseline and repo-state corrections

| Fact | Verified state |
|---|---|
| `origin/main` tip | `94339d1` (PR #1093). Matches the audit's baseline; no drift. |
| Local checkout | Branch `fix/payments-money-correctness` @ `12e2a3cf`, **squash-merged as PR #1080** on 2026-11-26. The 11 local commits are already in `main` in squashed form; nothing to salvage. |
| Working tree | Clean except `docs/plans/README.md` (+2 plan entries) and untracked plan/assessment docs. The 18 modified files the audit saw were in **a different checkout** (`~/workspace/audit/…`), not this one. |
| Action | Branch all remediation work from `origin/main` in a worktree. Do not deploy, rebase, or `git checkout` this working tree — the doc WIP is the user's and belongs to a separate session. |
| Deployed scope | `mentorships-infra-platform` builds `apps/platform`. `apps/web` builds nowhere. The audit's warning about a second payment surface does **not** apply today; it applies only if someone repoints a Vercel project at `apps/web`. |

**Consequence for the plan:** all line numbers below are from `origin/main`, and the work starts with a fresh worktree per workstream, not with this checkout.

---

## 2. Audit verification ledger

Legend: **C** = confirmed in code at `origin/main`; **C+** = confirmed and worse/broader than described; **D** = needs a product/operator decision; **O** = operator-only (dashboard/infra), no code.

### P0 — launch blockers

| # | Finding | Status | Evidence re-checked |
|---|---|---|---|
| P0-1 | No availability check at checkout; inventory decremented last | **C+** | Neither checkout route references inventory (`grep` = 0 hits). `decrementInventoryForPayment` throws `No inventory available` at `convex/instructors.ts:2489`. `restoreInventoryOnce` (`convex/sessionPacks.ts:875`) unconditionally `+1`s with no proof a decrement ever happened. **New:** `checkSeatAvailability` (`convex/instructors.ts:3631`) computes `remainingSeats = oneOnOneInventory − activeSeats` while `getPublicInstructors` treats the same field as remaining sellable. The two disagree; the availability query is unused by `apps/platform`. |
| P0-2 | Platform PayPal refund has no provider idempotency key | **C** | `apps/platform/app/api/admin/refunds/route.ts:170` calls `createPayPalRefund(captureId, amount, currency)` with no request id; `packages/payments/src/paypal/refunds.ts:18-45` has no id parameter. Stripe gets `idemKey` at `:143`. Provider call precedes the DB write at `:180`. |
| P0-3 | PayPal test bypass weaker than Stripe's; bypass sends carry no Inngest id | **C** | `apps/platform/app/api/webhooks/paypal/route.ts:51-55` checks only `TEST_WEBHOOK_BYPASS`, `NODE_ENV=development`, `x-test-bypass: 1`. Inngest sends at `:67` and `:83` have no `id`. Production branch `:255` has `paypal-capture-completed-${captureId}`. |
| P0-4 | `PAYPAL_WEBHOOK_ID` live-vs-sandbox unverified | **O/D** | Not determinable from code. `getWebhookId()` throws unless set; the value lives in Vercel Production+Preview and the edge Worker. |
| P0-5 | `completeOrder` / `refundOrder` have no state guards | **C** | `convex/orders.ts:720` and `:792` patch status unconditionally. `updateOrder` (`:585`) and `cancelOrder` (`:771`) both guard. |
| P0-6 | No staging gate; `TEST_WEBHOOK_BYPASS` bare checks disable UX gating; env vars undocumented | **C** | No `staging` remote branch. `deploy-on-main.yml` deploys platform+marketing+drive on any `main` push and verifies aliases. Bare `TEST_WEBHOOK_BYPASS === "true"` at `apps/platform/proxy.ts:479`, `components/navigation/protected-layout.tsx:121`, `app/dashboard/page.tsx:23`, `components/onboarding/instructor-page-gate-banner.tsx:60`. `.env.example` has **zero** `PAYPAL_*` and `TEST_WEBHOOK_BYPASS*` entries. |
| P0-7 | Fulfilment not atomic, no product snapshot, `DUPLICATE_INVOICE_ID` dead-end | **C** | `orders` schema has no product snapshot (`convex/schema.ts:264-290`). Worker reads live product and throws when null (`process-stripe-checkout.ts:152-159`). `resolvePayPalInvoiceId` derives the invoice id from the Convex order id (`packages/payments/src/paypal/orders.ts:99-125`), so any retry for the same order reuses it. No `DUPLICATE_INVOICE_ID` branch anywhere. |

### P1 — should fix before launch

| # | Finding | Status | Note |
|---|---|---|---|
| P1-1 | Stripe webhook sends have no Inngest id; no persisted event log | **C** | `apps/platform/app/api/webhooks/stripe/route.ts:188,240,290` — `inngest.send` with no `id`. No `webhookEvents` table in `convex/schema.ts`. |
| P1-2 | Instructor `isActive`/`isListed` unchecked at checkout | **C** | `getPublicProductById` (`convex/products.ts:77`) checks product only. Listing queries filter instructor visibility; checkout does not. |
| P1-3 | Expired-link fallback is dead code; wrong-email signup never links | **C** | Nothing sets `magic_link_failed=1`. `createSignInUrlForUser` callers: only the two checkout workers. No re-issue endpoint. |
| P1-4 | Discounted Stripe orders record full price | **C+** | `stripe/route.ts:107` `finalPrice = pack.price` → order `totalAmount`; `allow_promotion_codes: true` at `:272`. The worker *does* read `session.amount_total` for the **payment** (`process-stripe-checkout.ts:130`), so order and payment disagree — not just reporting. |
| P1-5 | Rate limiting fails open with no visible signal | **C** | `lib/ratelimit.ts` returns `null` on disabled Redis and inside `catch`. It does `reportError` to Axiom, but there is no alert and no health endpoint. |
| P1-6 | Upstash creds not Vercel Secrets | **O** | Code reads `UPSTASH_REDIS_REST_URL/TOKEN`; `REDIS_URL` has zero code hits. |
| P1-7 | No payment/email failure alerting; `reportError` no-ops without Axiom token | **C** | `git grep -i 'sentry\|pagerduty\|slack'` = 0 code hits. `lib/observability.ts:128-130` returns silently when `AXIOM_TOKEN`/`AXIOM_DATASET` unset. |
| P1-8 | Clerk session lifetime (7-day Hobby) undecided | **D** | No `sessionDuration` in code; Clerk Dashboard setting. Clerk policy forbids us changing it. |
| P1-9 | Expired/depleted pack refund close-out undefined | **C** | `closeOutRefund` (`convex/sessionPacks.ts:912`) has branches for rolled-into, carried-credits, and ordinary. No `expired`/`depleted` branch; all three call `restoreInventoryOnce`. |
| P1-10 | Stripe refund receipts not keyed per refund; zero-delta echo sends no email | **C** | `process-stripe-refund.ts:135,215` omit `idempotencyKey`; `:83-101` returns `alreadyRecorded` with no email. |
| P1-11 | No admin re-send confirmation | **C** | Reconcile reports `alreadyFulfilled`; both workers early-return on `paid` before the email step. |
| P1-12 | PayPal health does not verify webhook id belongs to the configured mode | **C** | `app/api/health/paypal/route.ts` does an OAuth token request only. |

### P2 — post-launch

| # | Finding | Status |
|---|---|---|
| P2-1 | PayPal webhook does not re-verify capture amount/status | **C** |
| P2-2 | Stripe worker uses `/orders/get-public-status` (no `userId`) | **C** — `process-stripe-checkout.ts:59`; the internal route `/orders/get-by-id-internal` exists at `convex/http.ts:1155`. |
| P2-3 | Convex `adminRefunds` action diverges and reads `PAYPAL_ENV` | **C** — `convex/adminRefunds.ts:22`. |
| P2-4 | Email Health label scope | **C** — already correct in code. Close as verified. |
| P2-5 | Production Stripe/PayPal health after cutover | **O** |
| P2-6 | Refund receipts omit order id | **C** — `apps/platform/lib/emails/refund-email.ts` has no `orderId`. |

### Additional findings from this re-verification

**A1 — `checkSeatAvailability` and `getPublicInstructors` disagree about what `oneOnOneInventory` means.**
`checkSeatAvailability` treats it as *capacity* (`capacity − activeSeats`); the listing queries and `decrementInventoryForPayment` treat it as *remaining sellable*. Today the availability query is unused by `apps/platform`, so the inconsistency is latent — but any P0-1 fix that starts consulting it would double-count. **Decision needed (§7 D-1):** define `oneOnOneInventory` as *remaining sellable* (matches every live writer and reader except `checkSeatAvailability`), and correct that one query.

**A2 — Stripe order total ≠ Stripe payment amount whenever a promotion code is used.**
The audit lists this as a reporting problem. It is worse: `orders.totalAmount` is what every refund-size guard and the admin UI key off, while `payments.amount` is `amount_total`. A 50 % promo produces an order that says `$99` and a payment that says `$49.50`. Refund validation reads the payment (`payment.amount`), so refunds stay safe, but Order Reporting and any future `order.totalAmount`-based logic are wrong. Fix in W1.

**A3 — Reservation semantics interact with order de-duplication.**
`createOrderInternal` reuses a pending/failed order inside 60 s (`convex/orders.ts:498`). A reservation keyed to the order must therefore be *idempotent per order id*, not incremented per call, or a double-submit consumes two slots.

**A4 — `TEST_WEBHOOK_BYPASS` also gates Playwright UX flows, so it cannot simply be deleted from code.**
Four call sites short-circuit onboarding gating for E2E. The fix is to gate them on `isNonProductionDeployment()` (same helper Stripe uses) rather than remove them. Note `isNonProductionDeployment` currently lives only inside the Stripe webhook route (`apps/platform/app/api/webhooks/stripe/route.ts:36-46`); W3 promotes it to `lib/env.ts` and reuses it in all five places.

**A5 — There is no `webhookEvents` table, but Inngest ids alone are not a durable record.**
Inngest dedupe covers the send; it does not prove an event was handled after a long retry window. W3 adds a small `webhookEvents` table for observability and a hard duplicate short-circuit.

**A7 (new, not in the audit) — expiry no longer forfeits sessions; the remaining defect is naming, notification, and refund semantics.**
`listExpiredPacks` (`convex/sessions.ts:1193`) filters `remainingSessions === 0` and only touches `depleted`/`expired` packs, with a comment citing D6. A pack past its access date with sessions left stays `active`, keeps its seat, its workspace, and stays bookable (`createSession` has no `expiresAt` check). The admin queue (`/admin/packs-with-sessions`, `convex/packAttention.ts`) and its `pause`/`contact`/`close` actions already exist. Two dead functions contradict this and must be deleted so nobody wires them up later: `processExpiredSessionPacks` (`convex/sessionPacks.ts:397`) bulk-marks every active pack past `expiresAt` as `expired` regardless of `remainingSessions`, and `expireSessionPack` (`:384`) is the single-row version. Neither has a live caller (only the visibility surface test). So D-2 is **not** an access-control problem: it is (a) user-facing copy still says "Expires", (b) no notice tells the student their sessions survived the date, (c) `closeOutRefund` does not distinguish pack state, and (d) A6 makes capacity one-way. Do not rebuild the expiry model — rename it and finish the edges.

**A6 (new, not in the audit) — inventory is one-way: no seat-release path restores it.**
`oneOnOneInventory` is decremented at purchase, but **none** of the four seat-release paths restore it: `releaseSeatImpl` (`convex/seatReservations.ts:588`), `releaseSeatById` (the hourly `checkSeatExpiration`, `:803`), `packAttention.ts:281`, and `adminOnboarding.ts:1812`. `restoreInventoryOnce` is called only from `closeOutRefund`. `inventoryChangeLog.changeType` has no release literal. Consequence: every student who completes a pack and leaves permanently consumes one sellable unit; an instructor trends to sold out and only an admin edit recovers the seat. This makes P0-1 a lifecycle fix, not just an add-a-hold fix, and it is why D-1 cannot be answered by "fix one query".

---

## 3. What "launch-ready" means here

Launch gate = **all P0** + the P1s that protect money or diagnosis: **P1-1, P1-5, P1-7, P1-10**. Everything else in P1 can ship in the same week if it is cheap; P2 ships post-launch.

Concretely, launch is authorised when:

1. Two concurrent buyers for the last seat produce **exactly one** paid fulfilment and one clean refusal (no stuck worker, no pack without inventory).
2. A double-submitted refund moves money **once**, on both providers.
3. A forged PayPal webhook on a non-production deployment is **rejected** without the shared key.
4. No order can transition `refunded → paid` or `paid → paid` through a replayed event.
5. A paid order that fails fulfilment is **visible in Admin and recoverable** without a manual database edit, and a PayPal retry after a failed fulfilment succeeds.
6. `PAYPAL_WEBHOOK_ID` is proven to be a live id and a live delivery is handled end-to-end.
7. A merge to `main` cannot reach the buyer-facing production domain without passing staging.
8. A payment or email failure raises an alert a human receives without opening Axiom.

---

## 4. Remediation workstreams

Eight workstreams, nine PRs (W1b is split out because it needs a decision). Each is independently reviewable and shippable. Dependencies are called out. Estimates are **implementation + tests**; §8 adds review churn.

---

### W1 — Money correctness (no new behaviour)

**Closes:** P0-2, P0-5, P1-2, P1-4, P1-10, P2-1, P2-6. **Depends on:** nothing (D-6 resolved). **Size:** 6.5 engineer-days.

| Step | Change | Files |
|---|---|---|
| 1 | **PayPal refund idempotency.** Add an optional `paypalRequestId` to `createRefund()` and pass the same deterministic key the Stripe branch builds: `refund:{paymentId}:{refundType}:{refundAmount}:{priorRefunded}`. Send it as `PayPal-Request-Id` on `refundCapturedPayment`. | `packages/payments/src/paypal/refunds.ts`, `apps/platform/app/api/admin/refunds/route.ts` |
| 2 | **Make a lost provider refund recoverable.** Before calling the provider, read the payment once; after the provider call, if the DB write throws, record the provider refund id in a durable place (the payment's `providerRefundIds` via a dedicated `recordOrphanProviderRefund` mutation) so the webhook echo — or a re-run — closes the gap. Minimum viable: write the provider id to the order's `failureMessage`-equivalent diagnostic field and alert. | `convex/payments.ts`, admin refunds route |
| 3 | **Terminal-state guards.** `completeOrder` refuses when `status ∈ {refunded, canceled}` and returns the existing row unchanged. `refundOrder` refuses when already `refunded`. Both become no-ops (not throws) so a replayed webhook does not fail the delivery. | `convex/orders.ts` |
| 4 | **Promotion-code totals.** On fulfilment completion, set `orders.totalAmount`/`currency` from `session.amount_total`/`currency` in the same mutation that creates the payment (or a dedicated `reconcileOrderTotal`). Alert on `abs(paid − catalog) > 0` with the promo code. Reject at checkout only if the discount is not configured. | `process-stripe-checkout.ts`, `convex/orders.ts`, `convex/http.ts` |
| 5 | **Stripe receipt idempotency + echo rescue.** Pass `idempotencyKey: refund-email:{paymentId}:{refundId}` at both call sites. On `appliedDelta <= 0`, still call `sendRefundNotification` with that key (Resend dedupes) so a failed admin send is rescued by the echo. | `process-stripe-refund.ts` |
| 6 | **PayPal webhook amount verification.** Compare the webhook capture's amount/currency with `order.totalAmount` before dispatching; on mismatch record a fulfilment error and alert instead of fulfilling. Mirrors `capture/route.ts:185-192`. | `app/api/webhooks/paypal/route.ts` |
| 7 | **Order id in receipts.** Add `orderId` to `RefundEmailArgs` / `RefundNotificationInput`, render an "Order" row + `X-Order-Id` header, pass `payment.orderId` from all four callers. | `apps/platform/lib/emails/refund-email.ts`, `refund-notification.ts` |
| 8 | **Inventory restore guard.** `restoreInventoryOnce` only `+1`s when an `inventoryChangeLog` row for the pack's purchase exists (and is not already reversed). Prevents drift on double close-out and on refunds of packs that never decremented. | `convex/sessionPacks.ts` |
| 9 | **Instructor availability at checkout (D-6 resolved).** In `getPublicProductById` (or a new `getPurchasableProductById`), resolve the instructor and return `null` when soft-deleted or `isActive === false`. **Do not** gate on `isListed` — secret instructors are purchasable by direct link/renewal. Distinct from W4's snapshot: this blocks *new* sales, W4 keeps *existing* paid orders fulfilable. Then change `getPublicInstructors` to **include** listed-but-inactive instructors with `available: false` (today it filters `isActive !== false` out), and render "currently unavailable" with the buy CTA disabled. | `convex/products.ts`, `convex/instructors.ts`, both checkout routes, both workers, directory + profile UI |

**Tests:** convex-test for guards (replay `complete` on refunded = no change), restore-once (refund twice = one `+1`), promo total reconcile; unit tests for the PayPal request-id builder and the receipt key. Admin-route test asserting the PayPal SDK receives `PayPal-Request-Id`.

**Acceptance:** the audit's P0-2 and P0-5 scenarios pass, plus: two $10 partials on a $20 Stripe payment each deliver twice → exactly two receipts with correct deltas; a failed admin receipt is rescued by the webhook echo exactly once.

**Excluded:** the expired/depleted close-out rule (W1b, below) because it needs the §7 D-2 decision.

---

### W1b — Refund close-out for expired/depleted packs

**Closes:** P1-9. **Depends on:** §7 D-2. **Size:** 1.5 engineer-days.

Implement the refund-by-state table in §7.2. Add explicit branches in `closeOutRefund` for `status ∈ {expired, depleted}`, paused packs, and packs whose seat is already `released`:

- Refund of an `expired` pack (seat already released): mark `refunded`, **do not** re-release the seat, and **do not** restore inventory — the unit was already returned when the seat was released (A6's fix). Return `inventoryRestored: false` with a reason.
- Refund of a `depleted`/grace pack: release the grace seat, restore inventory once.
- Refund of an active/paused pack: release the seat, restore inventory once.
- Never release a seat belonging to a *different, active* pack for the same instructor+student pair.
- Historical packs that expired before the A6 fix never returned their unit. Do **not** retrofit them in code; the W2 reconciliation report handles them with a human sign-off.

**Acceptance:** refund an expired pack → `status: refunded`, inventory unchanged, no seat transition; refund an active pack → unchanged existing behaviour; refund twice → one restore.

**Live verification status (Dec 6).** Active-pack refund (T3) passed live twice and idempotency (T4) is covered by tests. T1/T2/T5 need a pack in the post-A6 expired state, and Admin has no expire control. Decision: run the fixture on staging now, then one production backdate on a disposable live $5 pack pre-launch. `convex/refundFixtures.ts` provides gated internal helpers (`findFixturePacks`, `depletePackForFixture`, `backdatePackExpiry`, `getRefundFixtureState`) that operate on a real test-mode purchase; `TEST_FIXTURES_ENABLED=true` is required and must be unset afterwards. Procedure: [`docs/runbooks/refund-fixture.md`](../runbooks/refund-fixture.md). Tracked as the blocker on HUC-188.

---

### W1c — "Expiry" → access review date (UX, not access control)

**Closes:** the UX half of D-2. **Depends on:** D-2 answers. **Size:** 2.5 engineer-days. **Not a launch blocker, but cheap and high-perceived-quality.**

1. Delete `processExpiredSessionPacks` and `expireSessionPack` (dead, and both forfeit sessions if wired up).
2. Copy pass: remove "Expires"/"validity" from checkout, calendar pack card, dashboard, admin pack table, and emails. Replace with "Access review: {date}" and "Use them at your own pace."
3. One notice when the review date passes with sessions left (email + in-app, idempotent on `packId`): "You still have {n} sessions with {instructor}. They're yours — book whenever you're ready. Taking a break? Reply and we'll pause your seat."
4. Add a one-click **Raise capacity** action to `/admin/packs-with-sessions` (wraps the existing inventory mutation; shows before/after). Escalation path: `contact` → `pause` → **raise capacity**. `close` is only for a student who explicitly confirms they are finished (and for refund close-out) — never for an unreachable dormant student (D-2 B).
5. Student-facing status labels: Active / All sessions used / Seat released / Refunded. Never render "Expired".

**Acceptance:** a pack past its date with sessions left shows "4 sessions left" with no deadline, receives exactly one notice, and is bookable; raising capacity from the queue makes one new seat sellable without changing the student's pack; closing the pack after two contacts releases the seat and is audit-logged.

---

### W2 — Inventory reservation (the oversell fix)

**Closes:** P0-1 + A1 + A3 + A6. **Depends on:** §7 D-1. **Size:** 8.5 engineer-days. **Highest risk.**

**Design (recommended): `oneOnOneInventory` = remaining sellable units, with time-boxed holds.**

1. **New table `inventoryHolds`** (widen-only, no migration):
   `instructorId`, `mentorshipType` (`oneOnOne|group`), `orderId`, `status` (`held|consumed|released`), `expiresAt`, `createdAt`, `releasedReason?`. Indexes: `by_orderId`, `by_status_expiresAt`, `by_instructorId_status`.
2. **Reserve inside order creation, in one transaction.** Extend the order-create HTTP path with an optional `reservation: {instructorId, mentorshipType}` (the checkout route already has `pack.instructorId` and `pack.mentorshipType`). In the same mutation: check for an existing hold on this `orderId` (return it — A3), re-check the dedupe-reuse path, then `if inventory <= 0 throw SoldOut`, decrement, insert `held` hold with `expiresAt = now + HOLD_TTL` (30 min). Convex mutations are serialised, so two concurrent buys cannot both pass the check.
3. **Release paths.** `cancelOrder`/`cancelOrderInternal`, the Stripe `expired`/`checkout.session.async_payment_failed` events, the PayPal cancel route, and a 5-minute cron (`convex/crons.ts`) that releases `held` holds past `expiresAt` for non-paid orders. Release = `+1` + `status: released` + one `inventoryChangeLog` row (`changeType: "hold_released"`).
4. **Consume at fulfilment.** Replace `decrementInventoryForPayment` with `consumeInventoryHold({orderId, purchaseId})`: find the hold; if `held` → mark `consumed`, write the existing `checkout_purchase` log row (keeps `purchaseId` idempotency). If no hold (legacy paid order, admin recovery) → fall back to the current decrement-once. If the hold expired and inventory is now 0 → **do not** create a pack: mark the order `fulfilment_failed`, alert, and (W4) refund. This is the honest oversell outcome.
5. **Centralise the seat lifecycle (A6).** Route all four release paths through one `releaseSeatCore()` that (a) marks the seat released, (b) ends the workspaces where appropriate, and (c) returns the inventory unit **exactly once**, guarded by an `inventoryChangeLog` row with a new `changeType: "seat_released"` (widened union) keyed on the pack id. Without this, inventory is one-way and every departing student permanently costs capacity.
6. **Fix `checkSeatAvailability`** to `remainingSeats = oneOnOneInventory`, reporting `activeSeats` separately, so the two queries agree. Leave the route in place; wire it into the checkout page as a display-only "sold out" state (optional, 0.5 d).
7. **Add a reconciliation query + nightly cron** that recomputes expected inventory (`purchases − releases ± manual`) from `inventoryChangeLog` per instructor and flags drift in Admin. This is the safety net for the historical rows that were never restored and for any path missed later.
8. **Do not change** `getPublicInstructors` sold-out logic — it is already correct under the chosen semantics.
9. **Roadmap (not this PR):** migrate to derived availability (`capacity − active seats − active holds`) per the native-payments plan §4.9 once the ledger is clean. Model A is chosen for launch because every writer already means "remaining sellable" and only the restore was missing.

**Tests (convex-test):** inventory 1 → two `reserveInventory` calls: one succeeds, one rejects; two concurrent `createOrder` for the same instructor with inventory 1: exactly one hold; cancel releases; expiry cron releases; consume is idempotent per purchaseId; restore-once after a full refund returns inventory to exactly 1 (not 2).

**Acceptance (audit's own):** set `oneOnOneInventory=1`; run two complete purchases concurrently for the same instructor; exactly one paid order ends with an active pack/seat, the other is refused before payment (or failed+refunded if it races past checkout); then refund the winner and assert inventory is exactly 1.

**Implemented (this PR).** `inventoryHolds` is created inside the order mutation, so the check-and-decrement is atomic and a lost race returns 409 before the buyer reaches the provider. Fulfilment consumes the hold instead of decrementing again; abandon/failure/cancel releases it; a 5-minute sweep releases expired holds for unpaid orders. `releaseSeatCore` is now the single seat-release path (sweep, admin close, rollover, refund) and returns the unit exactly once, guarded by a `seat-release:<packId>` ledger row; refund close-out no longer restores unconditionally (A6). Admin inventory edits are logged. `checkSeatAvailability` now reports remaining-sellable. A nightly drift audit compares stored inventory with the latest ledger value.

Defaults: hold TTL **35 minutes** (30 + a 5-minute margin over the 31-minute Stripe session), expiry sweep every **5 minutes**. Known follow-ups: a late capture whose hold was resold fails loudly and needs the W4 refund path; `closeOutRefund` still ends shared workspaces for carried-credit packs (pre-existing).

**Risk:** the 30-minute hold can expire during a slow provider checkout. Mitigation: Stripe session `expires_at = 30 min`; PayPal capture re-verifies the hold and falls back to (4).

---

### W3 — Webhook integrity + environment guards

**Closes:** P0-3, P1-1, P1-12, A4. **Depends on:** nothing. **Size:** 4.5 engineer-days.

1. **Promote `isNonProductionDeployment()` to `apps/platform/lib/env.ts`** and reuse it in the Stripe webhook, the PayPal webhook, the Daily webhook, and the four UX bypass sites. Behaviour preserved on Vercel (`NODE_ENV=production` blocks even on preview).
2. **PayPal bypass parity:** require `TEST_WEBHOOK_BYPASS=true` + `TEST_WEBHOOK_BYPASS_KEY` non-empty + both headers + non-production. Add the same Inngest `id`s the production branch uses (`paypal-capture-completed-${captureId}`, `paypal-refund-${refundId}`).
3. **Stripe Inngest ids:** `stripe-checkout-${sessionId}`, `stripe-refund-${chargeId}`, `stripe-payment-failed-${sessionId}` at the three send sites.
4. **`webhookEvents` table** (`provider`, `providerEventId`, `type`, `receivedAt`, `status`, `orderId?`, `errorSummary?`; unique index `by_provider_eventId`). Both webhook routes insert at entry; a duplicate returns `200 {received: true, duplicate: true}` without dispatching. Insert-then-dispatch, mark `processed` after the send. Failure to record must not block delivery (log + continue) — it is an observability aid, not the only guard.
5. **`/api/health/paypal` webhook check:** `GET /v1/notifications/webhooks/{id}`, verify the returned `url` + event types belong to the configured `PAYPAL_MODE`, return `webhook: {id, matched, url}` and unhealthy with `webhook_mismatch` when not. Never echo the full URL query string.

**Tests:** bypass matrix (all four combinations of flag/key/production) for both providers; duplicate event id → one dispatch; health route with mocked PayPal returning a sandbox webhook id under `PAYPAL_MODE=live` → 503 `webhook_mismatch`.

**Acceptance:** audit P0-3 test passes; replaying a signed `checkout.session.completed` produces one fulfilment, one pack, one inventory decrement, one confirmation; `/api/health/paypal` goes unhealthy with a sandbox id under live mode.

**Implemented (this PR).** `isNonProductionDeployment()` moved to `apps/platform/lib/env.ts` and is now used by the Stripe route, PayPal route, Daily route, and the four onboarding-bypass UX sites. The PayPal bypass requires the same shared key and both headers as Stripe, and bypass sends carry the production Inngest ids. Stripe sends now carry `stripe-checkout-<session>`, `stripe-refund-<refund>` (per refund, not per charge), and a `webhookEvents` table persists every delivery: a duplicate is acknowledged without dispatching, and a ledger failure never blocks a verified delivery. `/api/health/paypal` already verifies the webhook id's mode (P1-12).

---

### W4 — Fulfilment recoverability

**Closes:** P0-7, P2-2. **Depends on:** W2 step 4 (the failed-fulfilment branch), W1 step 3 (guards). **Size:** 7 engineer-days. **Second-highest risk.**

1. **Product snapshot on the order.** Add optional `productSnapshot: { name, price, currency, sessionsPerPack, validityDays, instructorId, mentorshipType, paypalProductId? }` to `orders` (widen-only; no backfill). Write it in both checkout routes from the loaded product. Fulfilment reads the snapshot first; falls back to the live product only when absent (legacy orders). If neither available → record a fulfilment error, do not throw blindly.
2. **Explicit fulfilment state.** Add optional `fulfilmentState: "pending" | "fulfilling" | "done" | "failed"` and `fulfilmentError?` to `orders`. Set `fulfilling` right after `completeOrder`, `done` after the pack exists, `failed` in a `catchError`/`onFailure` on both Inngest functions (which currently have none). Paid + `failed` + no pack = the "stuck order" the audit wants surfaced.
3. **Admin needs-attention surface.** A filter/tab on `/admin/orders`: paid + `fulfilmentState ≠ done` + age > 10 min, with the error, the provider ids, and actions: **Re-run fulfilment**, **Refund and close**, **Mark resolved**. Reuse the existing reconcile route but add `force: true` so a `paid` order with no pack actually re-runs instead of reporting `alreadyFulfilled`.
4. **PayPal retry that cannot dead-end.** Add `checkoutAttempt` (number, default 0) to `orders`. The invoice id becomes `{orderId}-{attempt}` and the PayPal `PayPal-Request-Id` stays `{orderId}-{attempt}`. On a retry where `providerOrderId` exists and the previous order was not captured, the capture/read-back path runs first; if that capture succeeded, fulfil from it; only if it did not, increment `checkoutAttempt` and create a new order with a fresh invoice id. This keeps uniqueness per *capture attempt* while letting a legitimate retry proceed.
5. **Stripe worker uses `/orders/get-by-id-internal`** instead of `/orders/get-public-status` so `userId` is populated for guest orders (audit P2-2).
6. **Deactivation is no longer fatal:** with the snapshot, deactivating a product after checkout no longer strands the order. Add a nightly check that flags products deactivated while pending orders reference them.

**Tests:** (a) snapshot present + product deactivated → order fulfils from snapshot; (b) fulfilment throws mid-chain → `fulfilmentState=failed`, appears in the admin query, re-run completes; (c) PayPal: capture succeeds, fulfilment fails, retry creates attempt 2 with a new invoice id and succeeds; (d) guest Stripe order → pack attached to the correct buyer.

**Acceptance:** the audit's two P0-7 tests, plus: no order can be `paid` + no pack + not `failed` for more than 10 minutes without appearing in Admin.

**Implemented (this PR).** Both checkout routes write `productSnapshot` and new orders are born with `fulfilmentState: "pending"`; a retry backfills a legacy order's snapshot and state. Both workers read the snapshot first and mark `fulfilling` → `done`, with a `catch` that records `failed` + the error (the `setFulfilmentState` mutation refuses to regress `done`). `fulfilmentUpdatedAt` anchors the 10-minute window, so a checkout that was just paid is not flagged while its worker is legitimately running. Admin gets a needs-attention banner backed by `GET /api/admin/orders/needs-attention`, the state/error in the order detail, and `force: true` on Re-send — without it the reconcile route only reported `alreadyFulfilled` for a paid order with missing records. PayPal retries advance `checkoutAttempt`, which appends to both `invoice_id` and `PayPal-Request-Id`; a `DUPLICATE_INVOICE_ID` rejection at create bumps the attempt and retries once, and the same issue at capture bumps it so the next checkout starts a fresh PayPal order instead of dead-ending. The attention probe reads only `pending`/`fulfilling`/`failed` through a `(status, fulfilmentState)` index rather than collecting every paid order. Legacy paid orders (no state) are treated as already fulfilled by a duplicate webhook and only re-run through a forced reconcile, so the widen step cannot double-fulfil pre-W4 orders; a duplicate webhook that arrives while a run holds `fulfilling` is skipped for the same reason.

**Post-merge fix (T2 recovery).** Live verification found that a forced re-send was not idempotent at seat creation: `createSeatReservation` threw when a seat already existed for the pack, and the worker's HTTP fallback could not see the mutation's error text, so recovery deterministically 500'd. The mutation now returns the existing seat (and repairs a missing workspace link) instead of throwing, and both workers read the seat back on any create error rather than matching a string. Covered by two regression tests.

Deviations from the sketch: the banner is the surface (no separate tab), and "Mark resolved" / "Refund and close" reuse the existing order detail actions rather than new buttons. The nightly "product deactivated while a pending order references it" check is not included — with the snapshot, deactivation is no longer fatal, so it is a reporting nicety for W6.

---

### W5 — Onboarding and identity recovery

**Closes:** P1-3, P1-11. **Depends on:** nothing critical; benefits from W4's admin surface. **Size:** 5.5 engineer-days.

1. **Ticket re-issue endpoint.** `POST /api/checkout/resend-signin-link` (rate-limited `auth` policy): accepts `orderId` + `email`, verifies the order's owner resolves to that email (order owner `email:<x>` or Clerk lookup), issues a fresh 30-day ticket, sends one email with a fresh idempotency key `signin-resend:{orderId}:{uuid}`. Always returns `{ ok: true }` to avoid email enumeration. Wire the success page's dead branch to this from both the success page and `/sign-in` fallback copy.
2. **Set/remove `magic_link_failed`.** The worker knows whether a link was included (`hasSignInLink`). Persist that on the order (`signInLinkSentAt?` / `signInLinkStatus?: "sent" | "skipped" | "failed"`) and have `/api/checkout/status` return it; the success page renders the resend CTA when the link was not sent. Removes the dead parameter.
3. **Unlinked-pack reconciliation.** Nightly Inngest job: packs/seats/workspaces whose `userId` still starts with `email:` and are > 24 h old, grouped by email; surface a count + list in Admin (`/admin/students` filter or a small "Unlinked buyers" panel). Do **not** auto-link by a different email — that is an identity decision. Each row offers "Link to user" (search by email) and "Send claim email" (reuses step 1).
4. **Admin "Re-send confirmation".** `POST /api/admin/orders/[id]/resend-confirmation`: re-runs only the confirmation step with the existing `checkout-confirmation:{orderId}` key (or a fresh `…:{rawUUID}` key if the original failed), without re-running fulfilment. Button on the order detail next to Re-send refund (PR #1093).

**Tests:** order-owner mismatch → generic 200 and no email; correct owner → one link that signs in; duplicate click → one email per key; unlinked query lists a placeholder pack; resend-confirmation on a paid order sends one email with a tokenised link.

**Acceptance:** audit P1-3 and P1-11 tests.

**Implemented (W5a + W5b).** W5a shipped in #1121/#1123: `signInLinkStatus`/`signInLinkSentAt` on the order, the success-page resend form, `/api/checkout/resend-signin-link`, and the admin Re-send confirmation. W5b adds `convex/unlinkedBuyers.ts` — a >24 h, grouped-by-address list of packs/seats/workspaces still under `email:<address>` — and a panel at the top of `/admin/students`. "Link to account" resolves the Clerk user by the **same** address (a Convex mutation re-checks any synced `users` row and refuses a mismatch) and patches packs, seats and workspaces in one transaction with an audit row. "Send claim email" reuses the sign-in ticket when the address already has an account and sends a Clerk student invitation when it does not, so sign-up is bound to the address that owns the packs. Detection never links anything on its own.

Deviation: the plan asked for a nightly Inngest job; this ships as a Convex daily cron (`unlinked-buyers-digest`, gated by `UNLINKED_BUYERS_DIGEST_ENABLED`) to keep cutting Inngest executions. It posts a count-only Discord digest (no addresses) and the Admin panel remains the list. Covered by Convex tests (grouping, 24 h/default filters, refunded/deleted exclusion, same-address link + audit, mismatch refusal, digest gate/dedupe) and route/UI tests.

---

### W6 — Operational visibility and alerting

**Closes:** P1-5, P1-7. **Depends on:** §7 D-3 (alert destination). **Size:** 5 engineer-days.

1. **`sendOpsAlert()`** in `lib/observability.ts`: accepts `severity`, `event`, `context`, dedupes by `event + entityId` for 30 min (Convex table `opsAlerts` or Redis `SET NX EX`), and delivers to one configured channel. **Recommend email via the existing Resend sender to `ADMIN_EMAILS`** — no new vendor, no new secret, works today. Axiom monitors remain the secondary dashboard. If D-3 chooses Slack/Discord, the transport changes but the call sites do not.
2. **Call sites:** capture failure, webhook verification failure, fulfilment failed/stuck (from W4's `onFailure` + cron), refund provider failure, confirmation/refund email send failure, rate-limit disabled/failed, Axiom not configured in production.
3. **Stuck-fulfilment cron** (every 10 min): paid orders with no pack and `_creationTime < now − 10 min` → alert once per order + Admin row (W4).
4. **`/api/health/redis`:** `PING` via Upstash REST, reports `configured`, `reachable`, `latencyMs`; 503 when configured-but-unreachable. Extend `/api/health` to include `observability: {axiomConfigured}` and `ratelimit: {configured}`.
5. **Rate-limit visibility:** expose the last fail-open event count in the Admin health page (query the `opsAlerts` table or a small counter); keep fail-open behaviour (D-4 decides whether to fail closed).
6. **Deploy guard:** a build/CI step that fails when `NEXT_PUBLIC_URL` is missing or not an absolute URL in a production build (the `[SENSITIVE]` incident), and a runtime `reportError` when `AXIOM_TOKEN`/`AXIOM_DATASET` are absent in production.

**Tests:** alert dedupe; health route with Redis unreachable; email-failure path raises exactly one alert; stuck-order cron fires once.

**Acceptance:** break Redis auth in staging → alert within 5 minutes + `/api/health/redis` 503; force a capture failure → alert received without opening Axiom.

**Implemented (this PR).** `sendOpsAlert()` (`lib/ops-alerts.ts`) records a row in the new `opsAlerts` table first, then delivers to the Discord webhook in `ALERT_WEBHOOK_URL` (D-3). Dedupe is durable (30 min by default, per-event overrides) and delivery status + a safe failure code are stored, so a broken channel is visible on the Admin dashboard instead of silently dropping alerts. The transport is independent of Resend and of Axiom: if Convex is unreachable the alert is still delivered (without dedupe), and a fetch error never stores the webhook URL. Call sites: PayPal capture failure + amount mismatch, Stripe/PayPal webhook signature failures, both checkout workers' `failed` state, both refund workers' `onFailure`, purchase-confirmation and refund-receipt email failures, and rate-limit disabled/fail-open (throttled in-process before the durable key). The `ops-stuck-fulfilment-check` Inngest cron runs every 10 minutes over the W4 attention set and alerts once per order per day. `/api/health/redis` probes Upstash (503 only when configured-but-unreachable) and `/api/health` now reports `observability`/`ratelimit`/`alerts` as presence booleans. The Admin dashboard gets an Operations card with the 24h event counts, the last fail-open, undelivered alerts, and the configuration badges. `apps/platform`'s build runs `scripts/check-build-env.mjs`, which fails a Vercel production build when `NEXT_PUBLIC_URL` is missing or not an absolute http(s) URL, and `reportError` warns once when Axiom is unconfigured in production. Post-verification additions: an Admin "Send test alert" action exercises the record → Discord → mark-delivered path on demand, `opsAlerts.resolvedAt` lets a recovered condition (e.g. a refund email that succeeded on a later path) drop out of the Admin window, and `/api/auth/sync` mirrors a Convex admin role into Clerk so an `ADMIN_EMAILS`-bootstrapped admin passes the Clerk-only page gates.

Deviations: the plan suggested email; D-3 chose Discord, so the transport is a webhook (same call sites). The Admin health surface is a dashboard card rather than a new page. The build guard deliberately enforces only when `VERCEL_ENV=production` — CI and local builds legitimately have no public URL.

---

### W7 — Staging gate and environment hygiene

**Closes:** P0-6 (code portion), part of P1-6/P1-8 context. **Depends on:** §7 D-5 (topology choice). **Size:** 4 engineer-days code + operator workstream (§6).

**Decided 2026-12-01: branch-based staging backed by a Vercel custom environment. The full phased cutover — prerequisites, production domain move, customer cutover, rollback, and the env-var matrix — is in [`docs/runbooks/environment-cutover.md`](../runbooks/environment-cutover.md).** Only the code half is estimated here; Phases 0–3 are operator work with a 30-minute customer-visible window. Promotion of a preview artifact is *not* usable here: Vercel's docs are explicit that promoting a preview to production **triggers a complete rebuild with production environment variables** (only promoting an already-production-built deployment skips the rebuild, and that build would carry live keys, so it cannot serve as staging). Because `NEXT_PUBLIC_*` is inlined at build time, "build once, promote twice" is incompatible with staging/test vs. production/live credentials. The correct shape is two builds from the same commit:

| | Chosen |
|---|---|
| Flow | PR → CI → merge to `staging` → staging custom env (`dev.…`, test keys) → smoke → fast-forward `staging` into `main` → production build (live keys) |
| Gate | CI on PR + human smoke on staging + protected `main` that only accepts fast-forward merges from `staging` |
| Drift control | `main` is always an ancestor of `staging`; no commits land directly on either; no cherry-picks |
| Vercel | Pro plan, account limit **1** custom environment (verified) — exactly enough for one `staging` environment |
| Code change | new `deploy-on-staging.yml`; `deploy-on-main.yml` unchanged for production; branch protection + a CI check that the merge is fast-forward |

Rejected alternative: `main` → staging and promote to production. It rebuilds with production env, so the tested artifact is not the released one, and it needs a second branch/tag anyway.

Steps:

1. Create the Vercel custom environment `staging` bound to branch `staging`; move `dev.mentorships.huckleberry.art` off the platform project's **Production** environment onto it.
2. `main` must never auto-deploy to the buyer-facing domain from anything except a fast-forward of `staging`.
3. Separate env sets: Clerk dev keys, non-prod Convex, Stripe test keys, PayPal sandbox + sandbox webhook id, staging Resend sender (`EMAIL_FROM_STAGING` selected via `kind: "staging"` — currently zero callers, so add the selector).
4. Remove `TEST_WEBHOOK_BYPASS` from Production (or set `false`); W3 makes it inert in prod regardless.
5. Set `EMAIL_FROM_TRANSACTIONAL`.
6. Add every missing var to `.env.example`: `PAYPAL_MODE`, `PAYPAL_WEBHOOK_ID`, `TEST_WEBHOOK_BYPASS`, `TEST_WEBHOOK_BYPASS_KEY`, `UPSTASH_REDIS_REST_URL/TOKEN`, `ALERT_WEBHOOK_URL`/`ADMIN_EMAILS` note. Delete or rename `PAYPAL_ENV` (only `convex/adminRefunds.ts` reads it).
7. Docs: a short `docs/runbooks/deploy-promotion.md` with the staging → production merge, rollback (`vercel rollback`), and hotfix procedure (hotfix on `staging`, verify, ff-merge to `main`).

**Acceptance:** a commit pushed to `staging` deploys only to `dev.` with test keys; the same commit fast-forwarded to `main` deploys only to the buyer-facing domain with live keys; `TEST_WEBHOOK_BYPASS` is absent from Production; no production key appears in the staging environment; a staging purchase with test keys cannot touch live money; `main` rejects a non-fast-forward merge.

**Implemented — code half (this PR).** `deploy-on-staging.yml` runs after CI on `staging`: it deploys Convex with `CONVEX_DEPLOY_KEY_STAGING`, reuses the Vercel custom-environment build when one exists, falls back to `VERCEL_STAGING_PLATFORM_DEPLOY_HOOK_URL`, and waits for `VERCEL_STAGING_URL/api/health` when that variable is set. Missing staging configuration is a warning, not a failure, until W7b enables it. `fast-forward-guard.yml` requires PRs into `main` to come from `staging` and to contain `origin/main`; it is not yet a required check (adding it before the workflow is on `main` would block every PR). `ci.yml` now runs on pushes to `staging` but keeps production codegen strictly main-only; `test.yml` runs PRs/pushes against `staging`. The email envelope now defaults to the `staging` sender when `VERCEL_ENV=staging`, closing the zero-caller gap; `convex/adminRefunds.ts` prefers `PAYPAL_MODE` over the legacy `PAYPAL_ENV`; `.env.example` documents the PayPal mode/webhook ids, test-bypass flags and `ADMIN_EMAILS`. The routine promotion/hotfix/rollback procedure is in [`docs/runbooks/deploy-promotion.md`](../runbooks/deploy-promotion.md). The host stays `staging.mentorships.huckleberry.art` (not `dev.`, which remains a permanent 301) per `environment-cutover.md`.

**W7b provisioned 2026-12-04:** staging is live at `staging.mentorships.huckleberry.art` on Convex `mentorships-staging`, with test Stripe, sandbox PayPal, a separate Redis, staging Resend and branch protection on `main` (`Review Gate` + `Fast-forward guard`). Follow-ups fixed in the next PR: the Deploy on Staging pre-check is filtered to the staging custom environment (a shared SHA with main made it skip the hook), `syncUser` seeds an `ADMIN_EMAILS` allowlisted email as admin on insert (existing rows are never elevated), and the bootstrap steps (Clerk `convex` JWT template, webhook, linked instructors, Resend subdomain) are in `deploy-promotion.md`.

---

### W8 — Post-launch polish

**Closes:** P2-3, P2-4, P2-5. **Size:** 2 engineer-days.

- **P2-3:** retire `convex/adminRefunds.ts` when marketing is retired; until then add close-out + the shared receipt + fix the `users`-row guard + `PAYPAL_ENV` → `PAYPAL_MODE`.
- **P2-4:** no code change — close as verified (label is correct).
- **P2-5:** operator verification after cutover (§6).

---

## 5. PR / merge plan

Each row is a separate PR (small review surface, mandatory Greptile + CodeRabbit gate per `AGENTS.md`).

| PR | Workstream | Closes | Blocking launch? | Size (d) |
|---|---|---|---|---|
| 1 | W1 money correctness | P0-2, P0-5, P1-2, P1-4, P1-10, P2-1, P2-6 | **Yes** | 6.5 |
| 2 | W2 inventory reservation | P0-1, A1, A3, A6 | **Yes** | 8.5 |
| 3 | W3 webhook integrity | P0-3, P1-1, P1-12 | **Yes** | 4.5 |
| 4a | W4 fulfilment state + snapshot | P0-7 (part 1), P2-2 | **Yes** | 4.5 |
| 4b | W4 PayPal retry + admin recovery | P0-7 (part 2) | **Yes** | 2.5 |
| 5 | W6 ops visibility + alerting | P1-5, P1-7 | **Yes** | 5 |
| 6 | W7 staging gate (code) | P0-6 (code) | **Yes** | 4 |
| 7 | W5 onboarding recovery | P1-3, P1-11 | No (same week) | 5.5 |
| 8 | W1b expired-pack close-out | P1-9 | No | 1.5 |
| 9 | W8 polish | P2-3, P2-4, P2-5 | No | 2 |
| 10 | W1c expiry→review-date UX | UX half of D-2 | No (recommended) | 2.5 |

**Launch-gate PRs:** 1, 2, 3, 4a, 4b, 5, 6 = **35.5 engineer-days**. All ten = **47 engineer-days**.

Every PR that touches `convex/schema.ts` files a Linear “Verify … on prod” issue per the repo convention and carries the `schema-change` label. As drafted those are **PR 2** (`inventoryHolds` + `checkSeatAvailability`), **PR 4a** (`orders.productSnapshot`, `fulfilmentState`), **PR 4b** (`orders.checkoutAttempt`), **PR 7** (`orders.signInLink*`), and optionally **PR 5** if `opsAlerts` is persisted in Convex instead of Redis. All are widen-only. Use `.staged()` for any validator change on the large tables (`sessions`, `workspaceMessages`, `adminOnboardings`); `orders` and the new tables are small and do not need it.

---

## 6. Operator workstream (no code, cannot be done by an agent)

These are calendar-bound and should start on day 1 in parallel with W1.

| # | Task | Blocks | Effort |
|---|---|---|---|
| O-1 | **Verify `PAYPAL_WEBHOOK_ID`** against PayPal Developer Live vs Sandbox webhooks; update Vercel Production+Preview and the edge Worker; redeploy; confirm `/api/health/paypal`. Then deliver a live `PAYMENT.CAPTURE.REFUNDED` and confirm it is accepted. | P0-4, launch | 0.5 d + wait |
| O-2 | **Verify every key's mode** (Stripe `sk_live`/`sk_test`, PayPal live/sandbox client id, Clerk `pk_live`/`pk_test`, Convex deployment) in its own dashboard before assigning to a Vercel environment. | P0-6 | 0.5 d |
| O-3 | **Create the Staging environment** in Vercel + attach `dev.` to it + set the staging variable set. | P0-6 | 0.5 d |
| O-4 | **Remove `TEST_WEBHOOK_BYPASS` from Production** (or set `false`); confirm `EMAIL_FROM_TRANSACTIONAL` is set. | P0-6 | 0.1 d |
| O-5 | **Upstash creds as Vercel Secrets** (`UPSTASH_REDIS_REST_URL/TOKEN`); clear "Needs attention"; confirm nothing reads `REDIS_URL` before deleting it. | P1-6 | 0.2 d |
| O-6 | **Confirm the production Stripe webhook endpoint** exists and matches the platform URL after cutover; run `/api/health/stripe` on the production domain. | P2-5, launch | 0.2 d |
| O-7 | **Clerk session lifetime decision** (Pro 90-day vs Hobby 7-day) and, if buying Pro, any dashboard config. Clerk config is otherwise off-limits per `AGENTS.md`. | P1-8, launch-quality | 0.2 d + purchase lead time |
| O-8 | **Alert destination** for W6 (email to `ADMIN_EMAILS` recommended; Slack/Discord if preferred). | W6 | 0.1 d |
| O-9 | **Post-cutover live smoke**: one live $5 Stripe purchase + full refund, one live PayPal purchase + full refund, check both receipts and the Admin end states. | launch sign-off | 0.5 d |

---

## 7. Decisions

### 7.1 Resolved 2026-12-01

| # | Decision | Resolution | Consequence |
|---|---|---|---|
| D-1 | Inventory semantics | **Remaining-sellable** for launch. `oneOnOneInventory` is what can still be sold. | W2 adds the missing restore on seat release (A6) and a drift reconciliation. Derived-availability (`capacity − active seats − holds`) stays the post-launch migration, not a launch change. |
| D-3 | Alert destination | **Discord incoming webhook.** | `ALERT_WEBHOOK_URL` in Vercel; one private channel; independent of Resend so email failures can still alert. Dedupe still applies (Discord allows ~5 requests/2 s per webhook). |
| D-4 | Rate limiting | **Fail open + alert**, hard limits at Cloudflare. | App layer never blocks traffic on Redis; Cloudflare rate limits on `/api/checkout/*` and `/api/auth/*` are the real backstop; `/api/health/redis` + alert on fail-open. |
| D-5 | Staging topology | **Branch-based `staging` + one Vercel custom environment.** Full phased plan: [`docs/runbooks/environment-cutover.md`](../runbooks/environment-cutover.md). Pro plan, 1 custom-env allowance — verified. Promotion of a preview artifact is rejected: Vercel rebuilds it with production env vars, so it is not the tested artifact, and `NEXT_PUBLIC_*` is baked at build time. | W7 rewritten (see §4 W7). Fast-forward-only `staging` → `main` keeps source identical while each environment builds with its own keys. |
| D-6 | Instructor availability | **Approved (option A): `isActive` = accepting new students; `deletedAt` = gone; `isListed` = publicly displayed.** | Checkout blocks on `deletedAt` or `isActive === false` only; `isListed === false` (secret instructors) must remain purchasable by direct link/renewal. `getPublicInstructors` currently **excludes** inactive instructors — change it to include listed-but-inactive with an `available: false` flag and render "currently unavailable". Blocking copy + API error code `instructor_unavailable`. |
| D-7 | Clerk session lifetime | **Upgrade to Pro and set a longer maximum lifetime.** Verified: current production instance is exactly 7 days (`session_settings.maximum_lifetime.duration_seconds = 604800`, enabled); Pro allows 5 minutes to 10 years. | Set **90 days** (covers the 60–90-day pack, matches the "lead a cohort" rhythm). Optionally add a 30-day inactivity timeout as a security backstop on shared/admin devices. Existing sessions keep 7 days until the user next signs in — a safe, gradual rollout. Clerk config is dashboard-only and outside the code PRs. |

### 7.2 Still open — D-2 (pack "expiry")

**What is actually true today (verified A7):** sessions are *not* forfeited. A pack past `expiresAt` with sessions left stays `active`, keeps its seat and workspace, and is bookable. Only fully-used packs (`remainingSessions === 0`) go `depleted` → 7-day grace → seat released → `expired`. `/admin/packs-with-sessions` already lists overdue/dormant packs with `contact`, `pause`, and `close`.

**So the problem is the word, not the rule.** Proposal:

1. **Retire "expires"/"validity" from product language.** `validityDays`/`expiresAt` become an **access review date** ("we'll check in on {date}"), never a forfeiture date. Calendar pack card: "4 sessions left" (drop "Expires: …"). Checkout copy: "4 sessions — use them at your own pace."
2. **One notice when the date passes with sessions left:** email + in-app, "You still have {n} sessions with {instructor}. They're yours — book whenever you're ready. Taking a break? Reply and we'll pause your seat." Idempotent on the pack id.
3. **Statuses mean lifecycle, not punishment:** `active` (has sessions), `depleted` (all sessions used, within renewal window), `expired` (seat released after depletion), `refunded` (money returned). UI labels: "Active", "All sessions used", "Seat released", "Refunded". Never show "Expired" as a student-facing state.
4. **Two levers for availability, neither touches the student's sessions:** *Raise capacity* (adds a sellable seat; exists as an inventory edit — move it into the pack queue as a one-click action) and *Close pack* (releases the seat; only after contact; audited; explicit that remaining sessions are forfeited). Instructors can request a close from their dashboard; admins execute.
5. **Refund by state (this is the actual P1-9 fix):**

| Pack state at refund | Money | Seat | Inventory | Sessions |
|---|---|---|---|---|
| `active`, seat held | refund | release | +1 | gone (pack `refunded`) |
| `depleted` / seat in grace | refund | release grace seat | +1 | already 0 |
| `expired` (seat already released) | refund | no-op | **no change** | already 0 |
| paused (`expiresAt` extended) | refund | release | +1 | gone |
| carried into a newer pack | refund | per existing carry rule | +1 for the refunded purchase only | carried credits preserved |

6. **No automatic forfeiture, ever.** If the business wants dormant students to stop blocking sales, the answer is capacity (lever 1), not revocation. That is the operationally smooth path and the desirable UX: the student keeps what they paid for; the instructor sells the new seat.
7. **Rename in the admin UI:** "Expires" → "Access review", "Active" → "Accepting new students", "Listed" → "Public profile visible" (D-6).

**Resolved 2026-12-01:**
- A. **Yes** — "sessions never expire; the date is a check-in" is the promise.
- B. **Capacity is always raised; never forfeit a dormant student's sessions.** No admin "close after N contacts" rule. `closePack` stays only for (i) a student who explicitly confirms they are finished and (ii) refund close-out. If an unreachable student holds capacity, the remedy is one more sellable seat, not revocation.
- C. **Request-only for launch.** Instructors ask an admin to raise capacity; self-serve comes later, and the request path stays available permanently.
- D. **Open** — the renewal window length; see below.

**D — what the renewal window is (for clarity).** It is not a session deadline. It is a **seat hold after the pack is exhausted**: when the last session is completed, the pack goes `depleted` and the seat moves to `grace` for 7 days (`convex/sessions.ts:1302`, `convex/seatReservations.ts:704`). During those 7 days the student cannot book (zero sessions left) but keeps the seat and workspace, so a renewal lands on the same instructor without competing for capacity. At the end, the seat is released and the workspace ends (read-only); a later purchase reuses the same workspace but the seat may have gone to someone else. The student gets a renewal reminder at depletion and a final warning before release.

Options: `0` (release immediately), `7` (today), `14`, `30`. Recommendation: **14 days**, because with B (capacity is raised rather than revoked) a held seat is cheap, and 7 days is tight for a student deciding whether to continue. The window is a constant, not a schema change.

### 7.2b D-6 evidence — what `isActive` and `isListed` do today

| Fact | Evidence |
|---|---|
| Created instructors default `isActive: true, isListed: true` | `convex/instructors.ts:2050,2202`; admin create form `isListed: true` |
| `deactivateInstructorInternal` sets **only** `isActive: false` | `convex/instructors.ts:4157` |
| Delete sets `deletedAt`, `isActive: false`, `isListed: false` | `convex/adminMigration.ts:703` |
| Public directory requires **both** `isActive !== false` and `isListed !== false` | `convex/instructors.ts:1500-1515` |
| Public profile requires **only** `isListed !== false` | `convex/instructors.ts:1299` |
| Admin onboarding eligibility requires `isActive !== false` and not deleted | `convex/adminOnboarding.ts:62-68` |
| Booking (`createSession`) checks **neither** | `convex/sessions.ts:600-640` |
| Checkout checks **neither** | both checkout routes |

Read together: `isActive === false` already behaves as **"do not show, do not onboard, but let existing students finish"** — i.e. paused / not accepting new students — while `deletedAt` is the terminal "gone" state and `isListed` is the visibility switch (which is why deleting also clears it). Nothing in booking or checkout consults either field, which is the actual P1-2 hole.

**Recommendation:** keep one field. Define `isActive` = accepting new students, `deletedAt` = discontinued, `isListed` = publicly displayed. Then: block checkout on `isActive === false`/deleted; never gate on `isListed` (secret and temporarily-hidden instructors stay purchasable by direct link); show listed-but-inactive as "currently unavailable". If instead `isActive === false` is meant to mean "discontinued", then the "unavailable" UX is wrong (hide them) and a separate pause flag is needed — that is the choice to make.

---

### 7.3 Operator dependencies

The earlier plan's open items (Kajabi cutoff date, offer map, webhook single-target) remain owned by the cutover track and do **not** block the code work here, except the webhook single-target decision, which O-6 depends on.

---

## 8. Estimates

### 8.1 Engineer effort (implementation + tests)

| Workstream | Days |
|---|---|
| W1 money correctness | 6.5 |
| W2 inventory reservation | 8.5 |
| W3 webhook integrity | 4.5 |
| W4 fulfilment recoverability | 7.0 |
| W5 onboarding recovery | 5.5 |
| W6 ops visibility | 5.0 |
| W7 staging gate (code) | 4.0 |
| W1b + W8 polish | 3.5 |
| W1c access-review UX | 2.5 |
| **Total** | **47** |
| **Launch-gate subset** (W1, W2, W3, W4, W6, W7) | **35.5** |

### 8.2 With the mandatory review cycle

Every PR needs Greptile + CodeRabbit, and the repo's history (PR #1018) shows green checks can hide P1 comments. Budget **+30 %** for review churn and re-work:

- Full scope: **~61 engineer-days**.
- Launch gate: **~46 engineer-days**.

### 8.3 Calendar

Assumes 5 productive days/week, one senior engineer, agent-assisted implementation, reviews running in parallel with the next PR.

| Team | Launch gate | Full P0–P2 |
|---|---|---|
| 1 engineer | **9–10 weeks** | 11–12 weeks |
| 2 engineers (split money/inventory vs. webhooks/ops/staging) | **5.5–6.5 weeks** | 7–8.5 weeks |

Operator work (§6) is ~3 days of attention spread across the same window; O-1 and O-7 have external lead times and should start immediately.

**Shortest credible path to launch:** ~5.5 weeks with two engineers, provided D-1…D-7 are answered in week 1 and O-1/O-2/O-3 start on day 1.

### 8.4 What an agent can and cannot do

- **Can:** implement all W1–W8 code, write the convex-test/unit suites, open PRs, run typecheck/lint/build/tests, draft the runbooks and env documentation.
- **Cannot (needs a human):** any Vercel/Clerk/PayPal/Stripe dashboard change, the live payment smoke, the Clerk Pro purchase, and every decision in §7. These are the calendar risk, not the code.

---

## 9. Pre-launch verification matrix

Run in staging first, then a reduced live pass at cutover.

| # | Scenario | Pass condition |
|---|---|---|
| T1 | Two concurrent buyers, inventory 1 | One paid order with pack+seat; one refused/failed+refunded; inventory back to 0 after the sale, 1 after a refund of the winner |
| T2 | Double-submit a $1 PayPal partial refund | One PayPal refund id; payment shows $1, not $2 |
| T3 | Forged PayPal webhook without the bypass key | 400/401; no fulfilment |
| T4 | Replay a signed PayPal capture-completed after a refund | Order stays `refunded`; no new pack/seat |
| T5 | Deactivate a product between checkout and webhook | Order fulfils from the snapshot; no stuck order |
| T6 | Capture PayPal, fail fulfilment, retry checkout | Second attempt succeeds with a new invoice id |
| T7 | Stripe purchase with a 50 % promo code | Order total, payment amount, and receipt agree on the charged amount |
| T8 | Two $10 partials on a $20 Stripe payment, webhooks delivered twice | Exactly two receipts with the correct deltas |
| T9 | Guest purchases, ticket expires, resend link | New link signs the buyer in with the pack visible |
| T10 | Break Redis auth in staging | Alert within 5 min; `/api/health/redis` 503 |
| T11 | Merge to `main` | Reaches staging only; production unchanged until promoted |
| T12 | Live delivery of a PayPal webhook after O-1 | Accepted and processed; `/api/health/paypal` healthy with `webhook.matched` |
| T13 | Live Stripe $5 + full refund; live PayPal $5 + partial then full refund | Receipts, pack/seat/workspace end states, and Admin states all correct |

---

## 10. Risks and what would change this plan

1. **P0-1 and P0-7 are state-machine changes**, not bug fixes. They touch the schema, both providers, the workers, and Admin. If either turns out to need a migration of live rows, add 1–2 weeks. Current design is widen-only (optional fields + one new table), so this is unlikely.
2. **`PAYPAL_WEBHOOK_ID` may already be wrong.** If O-1 finds a sandbox id, every live webhook event since the switch has been rejected — check Axiom/Admin for silent gaps and reconcile any live purchases made after Nov 29.
3. **The mandatory two-bot review is the calendar bottleneck**, not implementation. Small PRs (≤400 lines) reviewed in parallel with the next workstream are the mitigation.
4. **Vercel env changes need operator approval** (`AGENTS.md`) and are inert until a redeploy. W7's acceptance must include a redeploy, not just a variable edit.
5. **Clerk is off-limits** except inspection. If O-7 chooses Pro, that is a purchase + dashboard decision, not a code change.
6. **The audit's cutover assumptions could shift.** If the production domain moves to `apps/platform` (Kajabi cutover) on a different date, W7's topology must be fixed before cutover, not after.
7. **If launch is pushed forward**, the absolute minimum is W1 + W2 + W3 + W4a (≈23.5 engineer-days) — but a launch with no staging gate and no alerting means the first incident is discovered by a buyer. Not recommended.

---

## 11. Immediate next actions

1. Close D-2 with the four questions in §7.2. Everything else is decided (§7.1).
2. Start O-1, O-2, O-3, O-5, and O-8 (Discord webhook) today — they have external lead times. O-7 (Clerk Pro + 90-day lifetime) can start as soon as billing is approved.
3. Create a worktree from `origin/main` for W1; open PR 1 (money correctness) — cheapest, highest-severity, unblocks the refund matrix.
4. File the Linear "Verify … on prod" issues for W2/W4/W6 at PR-open time, per the repo convention.
5. Schedule the staging smoke (T1–T11) as the launch gate; T12–T13 as cutover sign-off.
