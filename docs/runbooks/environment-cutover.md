# Environment cutover — staging, production, and the domain move

**Status:** staging is **live** (provisioned 2026-12-04) and its data isolation was verified on 2026-12-07. The remaining work is Phases 1–3: the production domain move and the customer cutover.
**Date:** 2026-12-01 (original); current state verified 2026-12-07
**Goal:** stop `apps/platform` from being simultaneously the development environment and the site real customers use, without a big-bang cutover and without a window where test credentials can reach a customer.

> **Current-state note (added 2026-12-23):** the 2026-12-07 facts and phases
> below are retained as the provisioning history. For current promotion and
> branch-protection rules, use [`deploy-promotion.md`](./deploy-promotion.md)
> and [`review-gate.md`](./review-gate.md). In particular:
> - `main` and `staging` have diverged; do not assume `main` is currently an
>   ancestor of `staging`. Normal promotion still goes through a `staging` PR
>   to `main` with a merge commit, then merges `origin/main` back into
>   `staging`; a narrow, explicitly approved selective-promotion exception also
>   exists for staging-equivalent changes, with normal checks/review and guard
>   conditions (see `deploy-promotion.md`).
> - Branch protection observed 2026-12-23 requires `Review Gate` +
>   `Fast-forward guard` on `main`, and `convex-codegen`, `typecheck-apps`,
>   `typecheck-convex`, `build-apps`, `Review Gate`, + `Fast-forward guard` on
>   `staging` (strict/up-to-date). `enforce_admins` is observed `false` on both;
>   repo policy still forbids admin/force/bypass and branch-protection edits.

**Verified facts (2026-12-07):**

| Fact | Value |
|---|---|
| Vercel plan | Pro. Custom environments available, account allowance **1** (used by `staging`). |
| Platform project | `mentorships-infra-platform` (`prj_Qcxbu6iZDxeUibBLGaydhOQ916pB`) |
| Platform domains today | `dev.mentorships.huckleberry.art` (platform app), `staging.mentorships.huckleberry.art` (staging custom environment), `mentorships-infra-platform.vercel.app` |
| Marketing project | `mentorships-infra-marketing` (`prj_3AXi02hFnBrl5ImGeC2X8HMxLuM2`) |
| Marketing domains today | `mentorships.huckleberry.art` (apex), `mentorships-infra-web.vercel.app` |
| Clerk application | `Huckleberry Art Mentorships` (`app_36RWtWA5qgKlkVGRRjlW2xaCfbF`) |
| Clerk production instance | 39 users; registered domain **only** `mentorships.huckleberry.art` (primary, not satellite) |
| Clerk development instance | 3 users (test) — used by staging |
| Current Clerk session lifetime | 7 days (604800 s) |
| Staging branch | **exists**; created from `main` (on 2026-12-07 `main` was an ancestor; branches have since diverged — see current-state note) |
| Non-production Convex deployment | **exists**: project `mentorships-staging`, deployment `hardy-alligator-227` |
| Production Convex deployment | `fine-bulldog-260` |
| Staging host | `staging.mentorships.huckleberry.art` — `/api/health` returns 200 and the `origin/staging` commit SHA |
| Staging CI deploy key | `CONVEX_DEPLOY_KEY_STAGING` is present in GitHub Actions secrets (name only; never print the value). A green "Deploy Convex to staging" step is possible only when it is non-empty. |

**What this means:** the 39 real accounts are already in the **production** Clerk instance, and `mentorships.huckleberry.art` still serves the marketing app. Staging now exists with its own Convex deployment and test credentials, so the remaining cutover is a **domain move**, not a database migration and not an environment split.

---

## 0. Current state (verified 2026-12-07)

Staging is live and isolated from production:

- **App:** `https://staging.mentorships.huckleberry.art/api/health` returns 200 and reports the same `VERCEL_GIT_COMMIT_SHA` as `origin/staging` at verification time (`85696832`).
- **Backend:** staging uses the separate Convex deployment `hardy-alligator-227` (`mentorships-staging`). Production stays on `fine-bulldog-260`.
- **Automated staging deploy:** `.github/workflows/deploy-on-staging.yml` runs after `CI` succeeds on a push to `staging`, runs `convex deploy` with `CONVEX_DEPLOY_KEY_STAGING`, then verifies the staging alias serves the pushed SHA. Production's `.github/workflows/convex-deploy.yml` is unchanged and still runs only on `main`.
- **Isolation proof:** a write through a staging **server** route (`POST /api/contacts`, whose handler uses `NEXT_PUBLIC_CONVEX_URL` server-side) landed in `hardy-alligator-227` and was absent from `fine-bulldog-260`. This proves server routes, not only the client bundle, point at staging.
- **Credentials:** staging runs the staging variable set (§3) — Clerk development instance, Stripe test, PayPal sandbox, a separate Redis, and the staging Resend sender.
- **Not done yet:** `dev.mentorships.huckleberry.art` still serves the platform app (HTTP 200, not a 301), and the apex still serves marketing. Phases 1–3 below are outstanding.

---

## 1. Target end state

| Branch | Vercel environment | Domain | Credentials |
|---|---|---|---|
| `main` | Production | `mentorships.huckleberry.art` | live Clerk, live Stripe, live PayPal, prod Convex |
| `staging` | custom env `staging` | `staging.mentorships.huckleberry.art` | Clerk **dev** instance, Stripe **test**, PayPal **sandbox**, staging Convex |
| — | Production (redirect) | `dev.mentorships.huckleberry.art` → 301 to production | none (redirect only) |

**Current state (2026-12-07):** the `staging` row is implemented. The `dev.` redirect and the apex move are not — both still serve their original content (see §0). This table is the target, not a description of today.

**Why a new `staging.` host instead of turning `dev.` into staging:** `dev.` is the URL customers have bookmarked today. Repointing it to test credentials would eventually serve a test environment to a customer with an old bookmark. A permanent redirect from `dev.` to production preserves every old link and makes it structurally impossible for a customer to land on staging.

**Promotion model (updated):** `staging` is the QA gate; `main` is production. Work merges into `staging`, is verified on `staging.`, then is promoted to `main` through a reviewed PR/merge commit; normal promotion preserves staging ancestry, and `origin/main` is merged back into `staging` to keep history aligned. The earlier literal "fast-forward only" description applied at 2026-12-07; a narrow, explicitly approved selective-promotion exception now exists for staging-equivalent changes (see [`deploy-promotion.md`](./deploy-promotion.md)), with normal checks/review and no admin/force bypass. Each environment builds separately because `NEXT_PUBLIC_*` is baked at build time and the credentials differ by design.

---

## 2. Phases

### Phase 0 — Prerequisites (complete 2026-12-04; zero user impact)

All items are done. Kept as the provisioning record; §0 is the verification that matters when checking the environment today.

1. ✅ **Staging Convex deployment.** `mentorships-staging` with deployment `hardy-alligator-227`; production remains `fine-bulldog-260`. Staging no longer writes to production data.
2. ✅ **`staging` branch** created from `main` (on 2026-12-07 `main` was an ancestor; branches have since diverged — see current-state note).
3. ✅ **Vercel custom environment `staging`** bound to branch `staging`, serving `staging.mentorships.huckleberry.art`.
4. ✅ **Staging variable set** (§3), including `NEXT_PUBLIC_URL=https://staging.mentorships.huckleberry.art`.
5. ✅ **`deploy-on-staging.yml`** deploys `convex/` to `hardy-alligator-227` after CI on `staging`, then verifies the alias serves the pushed SHA. Production's `convex-deploy.yml` / `deploy-on-main.yml` are unchanged.
6. ✅ **Staging seeded** with an admin, instructor, and test product; the Clerk dev instance has the `convex` JWT template and staging webhook. Bootstrap detail: [`deploy-promotion.md`](./deploy-promotion.md#fresh-staging-bootstrap-one-time-after-the-project-exists).
7. ✅ **Branch protection:** `main` requires a PR plus `Review Gate` and `Fast-forward guard`; `staging` requires `convex-codegen`, `typecheck-apps`, `typecheck-convex`, `build-apps`, `Review Gate`, and `Fast-forward guard` (strict/up-to-date). Direct pushes, force pushes, and deletions are blocked; see the current-state note for observed admin/review settings.

**Exit (met):** `staging.` serves the app with test credentials, writes to `hardy-alligator-227`, and `dev.` / `mentorships.` are untouched.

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
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | live | test key in the **Huckleberry Art Inc. sandbox** account (`acct_1SbMRJA4l1a5LDm7`) | Two Stripe endpoints: live → production, sandbox test → staging. The platform account's test mode (`acct_1SbMQzPDfvNtCoOW`) is **not** staging; endpoints or keys created there do not affect staging. |
| `PAYPAL_MODE` | `live` | `sandbox` | |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` | live app | sandbox app | |
| `PAYPAL_WEBHOOK_ID` | live webhook id | sandbox webhook id | P0-4 verifies the live id. |
| `RESEND_API_KEY` | live | live (or a restricted key) | Sending identity is what separates the environments. |
| `EMAIL_FROM_TRANSACTIONAL` | set (currently missing) | set | |
| `EMAIL_FROM_STAGING` | — | set | Selected by `defaultEmailKind`/`resolveFrom` on `VERCEL_TARGET_ENV === "staging"` (falling back to `VERCEL_ENV`); `send.ts` uses it as the kind default. |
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

## 5. Open questions

| # | Question | Status / why it blocks |
|---|---|---|
| Q1 | D-2 renewal window: 0 / 7 / **14** / 30 days? | A constant in two files; needed before W1c. |
| Q2 | Second Convex project for staging? | **Resolved:** `mentorships-staging` / `hardy-alligator-227` exists and is isolated. |
| Q3 | Staging hostname: `staging.mentorships.huckleberry.art` or `qa.`? | **Resolved:** `staging.mentorships.huckleberry.art` is live. |
| Q4 | Who executes DNS and the Vercel domain move, and is it Cloudflare? | The apex move is the only step with a short TLS window. |
| Q5 | When is the Phase 2 window (low traffic), and what is the customer comms channel? | Customers re-authenticate once after the domain move. |
| Q6 | Confirm `dev.` becomes a permanent redirect, not a repurposed staging host. | Otherwise test credentials can reach an old bookmark. |
| Q7 | Does anything else still depend on the marketing app's routes? | Determines the redirect map in Phase 3. |

---

## 6. Remaining code work

Already landed and verified:

- `deploy-on-staging.yml` — convex deploy + alias/commit verification on `staging` (green on the staging head).
- `fast-forward-guard.yml` and the staging CI gate.
- The `EMAIL_FROM_STAGING` selector keyed on `VERCEL_TARGET_ENV` (falling back to `VERCEL_ENV`) in `packages/emails/src/envelope.ts`.
- The production-deploy guard `apps/platform/scripts/check-build-env.mjs` (fails when `NEXT_PUBLIC_URL` is missing or not absolute https).
- The `docs/runbooks/deploy-promotion.md` operator card (merge, rollback, hotfix).
- The post-deploy staging smoke suite (`pnpm test:staging`, run by
  `.github/workflows/staging-smoke.yml` on `push` to `staging`) — see
  [`staging-smoke-suite.md`](./staging-smoke-suite.md).

Also landed (read-only):

- `scripts/verify-webhook-targets.ts` compares the Stripe and PayPal webhook
  targets with `NEXT_PUBLIC_URL` and fails when the expected endpoint is
  missing or the other environment's endpoint is enabled. It lists every
  PayPal webhook on the app (an old production webhook left alongside the
  staging one fails) and checks the same mode-specific webhook id the app
  verifies (`PAYPAL_WEBHOOK_ID_SANDBOX` / `_LIVE`, falling back to the legacy
  `PAYPAL_WEBHOOK_ID`). It refuses to run before any network call if the target
  and credentials disagree (for example a live Stripe key while checking
  staging).

  Run it with the target's credentials in the shell — never commit them. For
  staging, use the test key from the **Huckleberry Art Inc. sandbox** account
  (`acct_1SbMRJA4l1a5LDm7`), not the platform account's test mode
  (`acct_1SbMQzPDfvNtCoOW`):
  ```bash
  NEXT_PUBLIC_URL=https://staging.mentorships.huckleberry.art \
  STRIPE_SECRET_KEY=<sandbox account test key, sk_test_...> \
  PAYPAL_MODE=sandbox \
  PAYPAL_CLIENT_ID=<staging PayPal sandbox app client id> \
  PAYPAL_CLIENT_SECRET=<staging PayPal sandbox app secret> \
  PAYPAL_WEBHOOK_ID_SANDBOX=7NV57473GR9267804 \
  pnpm tsx scripts/verify-webhook-targets.ts --env staging
  ```
  The staging values live in the Vercel `staging` environment (and the PayPal
  webhook id above is the sandbox webhook the app verifies), not in this
  repository. The endpoint `we_1UkFv0PDfvNtCoOW61jQOujm` created in the platform
  account's test mode is **not** the staging endpoint; ignore it (or delete it)
  and verify the sandbox account instead. Production uses the `--env production`
  variant with `sk_live_...`, `PAYPAL_MODE=live`, and `PAYPAL_WEBHOOK_ID_LIVE`.
