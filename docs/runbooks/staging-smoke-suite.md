# Staging smoke suite

Post-deploy verification for the deployed staging app. The suite runs after
`.github/workflows/deploy-on-staging.yml` confirms that
`https://staging.mentorships.huckleberry.art` serves the commit CI just built.

It replaces the previous gap where nothing exercised the deployed app after a
staging deploy. It is **not** a replacement for unit, Convex, or local
Playwright suites, and it does **not** touch production.

## What it checks

| Area | Check | Auth required |
| --- | --- | --- |
| Health | `/api/health` is `healthy`, `environment: "staging"`, the Convex deployment is the pinned staging deployment (`hardy-alligator-227`), and (when provided) the deployed commit matches `STAGING_EXPECTED_SHA` | no |
| Integrations | `/api/health/stripe`, `/paypal`, `/email`, `/redis` are healthy; Stripe reports `mode: "test"` and a staging webhook; `/api/health/inngest` is reachable | no |
| Isolation | `/` and `/sign-in` send `x-robots-tag: noindex` and do not embed live Stripe keys | no |
| Sign-in surface | `/sign-in` returns HTML and renders Clerk | no |
| Auth gate | signed-out `/workspace` redirects to `/sign-in` with the workspace in `redirect_url` | no |
| Webhooks | Stripe rejects missing/invalid signatures (400); PayPal rejects a malformed unsigned delivery (not 2xx); Clerk rejects an unsigned delivery (400) | no |
| Dashboard | the test user signs in and `/workspace` loads without an application error | yes |
| Checkout | a session-pack checkout creates a Stripe **TEST** session (`cs_test_`, `checkout.stripe.com`); no payment is completed | yes |

The authenticated checks are skipped (reported, not failed) when
`STAGING_SMOKE_USER_EMAIL` is absent. The public checks still gate the deploy.

## Guardrails

- **Staging only.** `scripts/check-staging-target.mjs` and
  `tests/staging/helpers/staging-target.ts` reject
  `mentorships.huckleberry.art`, `www.mentorships.huckleberry.art`, and
  `dev.mentorships.huckleberry.art`. The canonical staging host is
  `staging.mentorships.huckleberry.art`; `localhost` is allowed for dry runs.
  A Vercel preview is allowed only with `STAGING_ALLOW_NONCANONICAL_HOST=1`.
- **Staging data only.** The Vercel environment label does not prove which
  database the app uses: a staging build pointed at production Convex would
  still report `environment: "staging"` with matching names. The suite pins the
  expected Convex deployment (`hardy-alligator-227` by default; override with
  `STAGING_EXPECTED_CONVEX_DEPLOYMENT` after recreating staging) and checks
  both the server and client slugs before any write.
- **No live payments.** The suite refuses `sk_live_` / `pk_live_` in the runner
  environment, and it reads `/api/health/stripe` first: checkout is refused
  unless the deployed app reports `stripe.mode: "test"`. The returned Checkout
  session id must contain `cs_test_`. The suite never completes a payment and
  never visits the hosted checkout.
- **No production data.** The suite reads staging Convex data and may create a
  pending staging order for the checkout check. It never writes to production.
- **No secrets in output.** The suite asserts health and webhook responses do
  not contain key material. Do not add secret values to test fixtures, PR
  bodies, or this document.

## Configuration

| Name | Type | Required | Purpose |
| --- | --- | --- | --- |
| `VERCEL_STAGING_URL` | repository variable | yes | staging base URL; already configured |
| `STAGING_EXPECTED_CONVEX_DEPLOYMENT` | repository variable | no | overrides the pinned staging Convex slug (default `hardy-alligator-227`) |
| `STAGING_SMOKE_USER_EMAIL` | repository secret | no | Clerk **development-instance** test user for sign-in/dashboard/checkout |
| `STAGING_SMOKE_PACK_ID` | repository variable | no | pins the product used for the checkout check |

For checkout, the suite uses `STAGING_SMOKE_PACK_ID` when set. Otherwise it
tries up to ten active products and skips PayPal-only products (they reject
Stripe checkout before creating a session). Pinning a dedicated Stripe TEST
pack is still recommended so the check is deterministic.

### Test-user requirement

`STAGING_SMOKE_USER_EMAIL` must be a Clerk development-instance test user whose
email contains `+clerk_test` (for example
`staging-smoke+clerk_test@your-domain.test`). Clerk test mode accepts code
`424242` without sending mail, so the workflow needs no inbox access.

Do not use a real customer mailbox. Creating the test user is an operator
action in the Clerk dashboard on the **development** instance; agents must not
create Clerk users without explicit approval.

If the product used for checkout has limited inventory, repeated smoke runs
create pending sessions that hold inventory for ~35 minutes. Seed a dedicated
high-inventory test pack and set `STAGING_SMOKE_PACK_ID` to it.

## Run locally

```bash
PLAYWRIGHT_TEST_BASE_URL=https://staging.mentorships.huckleberry.art \
STAGING_SMOKE_USER_EMAIL="staging-smoke+clerk_test@your-domain.test" \
  pnpm test:staging
```

Omit `STAGING_SMOKE_USER_EMAIL` to run only the public checks.

The guardrail can run on its own:

```bash
STAGING_BASE_URL=https://staging.mentorships.huckleberry.art \
STAGING_EXPECTED_SHA=<sha> \
  node scripts/check-staging-target.mjs
```

## CI wiring

`.github/workflows/staging-smoke.yml` runs on every push to `staging`:

1. wait for the `Deploy on Staging` run for this exact commit to succeed, so
   Convex is deployed and the Vercel alias serves the pushed SHA (matched via
   the run's logs; `workflow_run` runs report main's SHA in the API)
2. `node scripts/check-staging-target.mjs` (fails before browser install)
3. cache and install Chromium
4. warn when authenticated checks will be skipped
5. `pnpm test:staging`
6. upload `playwright-report/staging` and `test-results/staging` on failure

The trigger is `push`, not `workflow_run`, on purpose: GitHub executes
`workflow_run` workflows from the default branch (`main`), so a smoke job
merged only to `staging` would never run. A push workflow is read from the
pushed ref, which keeps the gate staging-local and avoids a production
promotion just to activate it. `deploy-on-staging.yml` continues to handle the
Convex deploy and alias/commit check.

Waiting for the deploy run (rather than only the alias) is deliberate: Vercel
can finish before the Convex deploy, and a smoke run against the previous
backend would be misleading. The workflow requests `actions: read` to read run
logs; the wait has a 20-minute wall-clock budget inside a 40-minute job.

A smoke failure turns the `Staging Smoke` run red but does **not** roll back
the deployment. Read the report artifact, fix forward on `staging`, and
re-run.

## Known warning

A malformed unsigned PayPal delivery currently reaches signature verification
and can return a 5xx. The suite treats it as rejected (not a 2xx) and records
a non-blocking warning; a clean 4xx is the better contract for a follow-up.
