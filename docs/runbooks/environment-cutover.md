# Environment cutover — staging, production, and the domain move

**Status:** Phase 0 partially executed — the `staging` environment is provisioned and
serving; the domain move, the redirect, and the Clerk/Stripe/PayPal credential split are
not. Re-verified 2026-12-07; see §0.
**Date:** 2026-12-01 (re-verified 2026-12-07)
**Goal:** stop `apps/platform` from being simultaneously the development environment and the site real customers use, without a big-bang cutover and without a window where test credentials can reach a customer.

**Verified facts (2026-12-01):**

| Fact | Value |
|---|---|
| Vercel plan | Pro. Custom environments available, account allowance **1**. |
| Platform project | `mentorships-infra-platform` (`prj_Qcxbu6iZDxeUibBLGaydhOQ916pB`) |
| Platform domains today | `dev.mentorships.huckleberry.art` (Production target), `mentorships-infra-platform.vercel.app` |
| Marketing project | `mentorships-infra-marketing` (`prj_3AXi02hFnBrl5ImGeC2X8HMxLuM2`) |
| Marketing domains today | `mentorships.huckleberry.art`, `mentorships-infra-web.vercel.app` |
| Clerk application | `Huckleberry Art Mentorships` (`app_36RWtWA5qgKlkVGRRjlW2xaCfbF`) |
| Clerk production instance | 39 users; registered domain **only** `mentorships.huckleberry.art` (primary, not satellite) |
| Clerk development instance | 3 users (test) |
| Current Clerk session lifetime | 7 days (604800 s) |
| Staging branch | **exists** (`origin/staging`), with a CI gate and `deploy-on-staging.yml` — see §0 |
| Non-production Convex deployment | **exists** — staging points at a different Convex deployment than production — see §0 |

**What this means:** the 39 real accounts are already in the **production** Clerk instance, and the app on `dev.` is using live Clerk keys. The cutover therefore does **not** migrate users. It moves the domain, splits the environments, and creates a real QA surface for the first time.

---

## 0. Status re-verified 2026-12-07

The table above was written 2026-12-01, when neither the staging branch nor a non-production
Convex deployment existed. Both are now in place. This section records exactly what was
measured, so the remaining rows of the runbook are not re-litigated from stale facts.

| Fact | Value |
|---|---|
| `staging` custom environment | Exists (`env_WtL7dPveQ92aL3B6XI85urCVWymo`), type `preview`, branch matcher `equals: staging` |
| `staging.mentorships.huckleberry.art` | Verified domain on that environment; serves HTTP 200 |
| Deployed commit at check time | `85696832` — same as `origin/main` |
| Staging Convex deployment | `hardy-alligator-227.convex.cloud` |
| Production Convex deployment | `fine-bulldog-260.convex.cloud` (also referenced by root `.env.local`) |
| Isolation | **Separate deployments, separate data.** Previews no longer write production rows. |

Two properties of this setup that are easy to misread:

1. **Staging inherits the `preview` variable scope.** `NEXT_PUBLIC_CONVEX_URL` has no
   staging-scoped override, so staging and **every preview branch** share
   `hardy-alligator-227`. That is one shared non-prod backend, not a per-branch sandbox: a
   preview booking and a staging booking meet in the same data.
2. **`GET /api/health` reports `"environment": "production"` on staging.** That field maps
   `process.env.NODE_ENV`, which is `production` for any built Next app
   (`apps/platform/app/api/health/route.ts:16`). It says nothing about the Vercel
   environment. Do not use it to decide which environment you are looking at.

**Still unverified — do not assume:** that staging is wired to the Clerk *development*
instance, Stripe **test** keys, and the PayPal **sandbox** (§1's target table). Separately,
whether the GitHub secret `CONVEX_DEPLOY_KEY_STAGING` is set cannot be confirmed from a
repository checkout; `deploy-on-staging.yml` degrades to a warning when it is absent, so its
presence in the workflow is not evidence that staging deploys Convex.

**Diagram correction:** §1's target end state already matches what was built, so it needs no
edit. What changed is that it is now the *current* state for staging, not the goal.

---

## 1. Target end state

| Branch | Vercel environment | Domain | Credentials |
|---|---|---|---|
| `main` | Production | `mentorships.huckleberry.art` | live Clerk, live Stripe, live PayPal, prod Convex |
| `staging` | custom env `staging` | `staging.mentorships.huckleberry.art` | Clerk **dev** instance, Stripe **test**, PayPal **sandbox**, staging Convex |
| — | Production (redirect) | `dev.mentorships.huckleberry.art` → 301 to production | none (redirect only) |

**Why a new `staging.` host instead of turning `dev.` into staging:** `dev.` is the URL customers have bookmarked today. Repointing it to test credentials would eventually serve a test environment to a customer with an old bookmark. A permanent redirect from `dev.` to production preserves every old link and makes it structurally impossible for a customer to land on staging.

**Promotion model:** `staging` is the QA gate; `main` is production. Work merges into `staging`, is verified on `staging.`, then fast-forwards into `main`. `main` accepts only fast-forward merges from `staging`, so the code tested is exactly the code released. Each environment builds separately because `NEXT_PUBLIC_*` is baked at build time and the credentials differ by design.

---

## 2. Phases

### Phase 0 — Prerequisites (zero user impact)

Nothing here touches `dev.` or the marketing domain.

> **Progress 2026-12-07:** items 1, 2, 3, and 5 are **done** and re-verified (§0). Item 4 is
> partly done — the Convex URL is present but inherited from the `preview` scope rather than
> scoped to `staging`; whether `NEXT_PUBLIC_URL` is set correctly for staging is **not
> verified**. Items 6 and 7 are **not verified** from a checkout.

1. ~~**Create a staging Convex deployment.**~~ **Done 2026-12-07** — a separate Convex project exists and staging points at it (§0). This was the gating item: without it, staging would write to production data.
2. ~~**Create the `staging` branch** from current `main`.~~ **Done** (`origin/staging`).
3. ~~**Create the Vercel custom environment `staging`** bound to branch `staging`; add `staging.mentorships.huckleberry.art` (CNAME to `cname.vercel-dns.com`).~~ **Done** — environment exists, domain verified, serving 200 (§0).
4. **Set the staging variable set** (§3). Critically `NEXT_PUBLIC_URL=https://staging.mentorships.huckleberry.art` — otherwise every email from staging links to production.
5. ~~**Add `deploy-on-staging.yml`:** deploy `convex/` to the staging deployment, then build/deploy the app to the `staging` environment. Production's `deploy-on-main.yml` is unchanged.~~ **Done** (#1107, hardened in #1114/#1133).
6. **Seed staging:** one admin user (Clerk dev instance → `/api/admin/convex/seed-role`, with the email in `ADMIN_EMAILS` for the automatic insert-time bootstrap), one instructor, one product with a Stripe **test** price. Verify a $5 test purchase end to end. The Clerk dev instance also needs the `convex` JWT template and the staging webhook endpoint before the first sign-in; seeded instructors need a linked Clerk user before onboarding emails resolve. See [`deploy-promotion.md`](./deploy-promotion.md#fresh-staging-bootstrap-one-time-after-the-project-exists) for the full bootstrap checklist.
7. **Branch protection:** `main` requires a PR, CI green, and a fast-forward from `staging`; direct pushes blocked. `staging` requires CI green.

**Exit:** `staging.` serves the app with test credentials; a test purchase fulfils with a separate database; `dev.` and `mentorships.` are untouched.

### Phase 1 — Production domain on the platform project (users still on `dev.`)

1. **Remove `mentorships.huckleberry.art` from the marketing project**, then **add it to the platform project's Production environment.** A Vercel domain can only belong to one project, so order matters. Expect a short DNS/TLS window; certificate issuance is usually under a minute but can take longer.
2. Run `GET /api/health`, `/api/health/stripe`, `/api/health/paypal` on the production domain. (They return 404 today because marketing is serving it — this is the first proof the platform is live there.)
3. **Live smoke on the production domain:** one $5 Stripe purchase + full refund; confirm the receipt, pack, seat, workspace, and Admin state.
4. Do **not** change the webhook endpoints yet. Leave Stripe/PayPal pointed at `dev.` until Phase 2 — both deployments share the same production Convex deployment and live keys, so events still fulfil correctly.

**Exit:** the production domain serves the platform, healthy, with one verified live purchase. `dev.` still serves customers exactly as before.

### Phase 2 — Customer cutover (the only customer-visible step)

Schedule a quiet 30-minute window. Announce it.

1. Freeze deploys on both branches.
2. **Switch the webhook endpoints first:** edit the existing Stripe endpoint URL to `https://mentorships.huckleberry.art/api/webhooks/stripe` (edit, do not create a new endpoint — a new endpoint means a new signing secret). Update the PayPal webhook URL similarly; confirm the webhook id still matches live mode (P0-4).
3. **Only after both webhooks point at production**, add a **301 redirect** from `dev.mentorships.huckleberry.art` to `mentorships.huckleberry.art`. Order matters: a redirect breaks POSTs (webhook deliveries are POSTs), so redirecting first would silently drop payments.
4. Verify: sign-in works on the production domain (customers re-authenticate once — Clerk cookies are per-domain), dashboard loads packs, checkout completes.
5. **Live smoke again on the production domain:** $5 purchase + partial refund + full refund; confirm emails and Admin state.
6. Unfreeze deploys.

**Rollback (any step):** remove the `dev.` redirect, point both webhook URLs back at `dev.`, and (only if the production domain itself is broken) re-assign `mentorships.huckleberry.art` to the marketing project. All three are dashboard operations; none requires a code rollback.

### Phase 3 — Settle and decommission

1. Keep the `dev.` 301 for at least 90 days, then remove it.
2. Preserve marketing URLs: build a redirect map from the marketing routes that still receive traffic to their platform equivalents. Moving the domain is trivial; not 404-ing a bookmarked page is a separate checklist.
3. Delete the paused duplicate project `mentorships-infra`.
4. Retire the marketing project once its last route is redirected.

---

## 3. Environment variable matrix

Names only. Values come from the owning dashboard; never commit a value.

| Variable | Production | Staging | Notes |
|---|---|---|---|
| `NEXT_PUBLIC_URL` | `https://mentorships.huckleberry.art` | `https://staging.mentorships.huckleberry.art` | Every email link is built from this. Gets `[SENSITIVE]` if copied from a redacted template — validate before deploy. |
| `NEXT_PUBLIC_CONVEX_URL` | prod Convex | **staging** Convex | Never share. |
| `CONVEX_DEPLOY_KEY` (CI) | prod | **staging** | Separate secret per environment. |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` / `CLERK_SECRET_KEY` | production instance (`pk_live_`/`sk_live_`) | **development** instance (`pk_test_`/`sk_test_`) | Verified: 39 real users already live in the production instance. |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | live | test | Two Stripe endpoints: live → production, test → staging. |
| `PAYPAL_MODE` | `live` | `sandbox` | |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` | live app | sandbox app | |
| `PAYPAL_WEBHOOK_ID` | live webhook id | sandbox webhook id | P0-4 verifies the live id. |
| `RESEND_API_KEY` | live | live (or a restricted key) | Sending identity is what separates the environments. |
| `EMAIL_FROM_TRANSACTIONAL` | set (currently missing) | set | |
| `EMAIL_FROM_STAGING` | — | set | **Code gap:** `kind: "staging"` has zero callers. Add a selector keyed on `VERCEL_ENV` in the email envelope. |
| `TEST_WEBHOOK_BYPASS` / `_KEY` | **absent / false** | `true` + a key | W3 makes it inert in production regardless. |
| `ALERT_WEBHOOK_URL` | production Discord channel | staging channel (or `[staging]` prefix) | See §4. |
| `UPSTASH_REDIS_REST_URL` / `_TOKEN` | prod | **separate** Redis or DB index | Shared Redis would let staging throttle production users. |
| `ADMIN_EMAILS` | prod admins | staging admins | |
| `AXIOM_TOKEN` / `AXIOM_DATASET` | prod | staging dataset | Otherwise observability silently no-ops. |

**Rule:** if a variable is not listed above, it must be explicitly scoped or not set. Do not copy the production set wholesale into staging.

---

## 4. Discord alert channel

1. Create a private channel, e.g. `#platform-alerts`, plus `#platform-alerts-staging`.
2. Channel → **Edit Channel → Integrations → Webhooks → New Webhook** → name it `Platform Alerts` → **Copy Webhook URL**.
   URL shape: `https://discord.com/api/webhooks/<id>/<token>`.
3. Add it in Vercel as a **Secret** named `ALERT_WEBHOOK_URL`:
   - Production environment → `#platform-alerts`
   - Staging environment → `#platform-alerts-staging`
4. **Redeploy** (Vercel bakes env at build time; changing the variable alone does nothing).
5. Local testing only: `apps/platform/.env.local` (gitignored). Never `.env.example` with a real URL.
6. Treat the URL as a credential — anyone with it can post to the channel. Rotate if it leaks.

---

## 5. Open questions before Phase 0 starts

| # | Question | Why it blocks |
|---|---|---|
| Q1 | D-2 renewal window: 0 / 7 / **14** / 30 days? | A constant in two files; needed before W1c. |
| Q2 | Do you have (or will you create) a **second Convex project** for staging? | Without it, staging writes to production data. This is the one true prerequisite. |
| Q3 | Is `staging.mentorships.huckleberry.art` the right hostname, or do you prefer `qa.`? | Domain addition and Clerk/emails depend on it. |
| Q4 | Who executes DNS and the Vercel domain move, and is it Cloudflare? | The apex move is the only step with a short TLS window. |
| Q5 | When is the Phase 2 window (low traffic), and what is the customer comms channel? | Customers re-authenticate once after the domain move. |
| Q6 | Confirm `dev.` becomes a permanent redirect, not a repurposed staging host. | Otherwise test credentials can reach an old bookmark. |
| Q7 | Does anything else still depend on the marketing app's routes? | Determines the redirect map in Phase 3. |

---

## 6. What can be built before the answers

Independent of Q1–Q7:

- `deploy-on-staging.yml` and the fast-forward check.
- The `EMAIL_FROM_STAGING` selector keyed on `VERCEL_ENV`.
- A production-deploy guard that fails when `NEXT_PUBLIC_URL` is missing or not an absolute https URL.
- The webhook-target verification script (compare the configured Stripe/PayPal endpoint with `NEXT_PUBLIC_URL`, fail loudly on mismatch).
- The `docs/runbooks/deploy-promotion.md` operator card (merge, rollback, hotfix).
