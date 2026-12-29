# Convex 1.52 staging soak

Staging/dev upgrade to **Convex 1.52.0**. This change is intentionally
staging-only: it must not be promoted to production or merged to `main`
without a separate operator approval after the soak window.

## Scope and version changes

| Location | Before | After |
| --- | --- | --- |
| `package.json` | `convex: ^1.51.2` | `convex: ^1.52.0` |
| `apps/platform/package.json` | `convex: ^1.51.2` | `convex: ^1.52.0` |
| `apps/marketing/package.json` | `convex: ^1.51.2` | `convex: ^1.52.0` |
| `apps/huckleberry-drive/package.json` | `convex: ^1.51.2` | `convex: ^1.52.0` |
| `pnpm-lock.yaml` | `convex@1.51.2` | `convex@1.52.0` (minimal lockfile update) |
| `trigger.config.ts` (`additionalPackages`) | `convex@1.51.2` | `convex@1.52.0` |
| `src/trigger/convex-backup.ts` (`npx` fallback) | `convex@1.51.2` | `convex@1.52.0` |

Next.js remains pinned at `16.5.3` in `apps/platform`; no Next, Clerk,
React, schema, or other dependency changes are part of this upgrade.

### Why 1.52.0 is safe for this codebase

From the packaged `convex@1.52.0` changelog:

- `v.function()` environment variables for components — additive; not used here.
- CLI auth guidance and exit-code fixes for `npx convex dev` — no code changes
  required.
- `signJwt` moved to a standalone `convex/server` export; `ctx.auth.signJwt`
  in mutations is deprecated (same token format). This repository has **zero**
  `signJwt` usage.
- No breaking changes to queries, mutations, actions, HTTP actions, schema, or
  `convex-test@0.0.55` compatibility.

`node scripts/check-convex-version.mjs` enforces the single workspace range,
installed-version alignment, and the two CLI pins.

## `signJwt` audit and typed-env exit path

- **Audit:** `git grep -i signJwt` returns nothing outside package metadata.
  `convex/auth.config.ts` only configures Clerk issuer domains as JWT
  providers (`providers` with `applicationID: "convex"`); it does not sign
  tokens. No deployment signing key material is configured.
- **Policy:** do **not** add `signJwt` usage (neither `ctx.auth.signJwt` nor
  the standalone helper). App authentication stays Clerk-issued JWTs. For
  dev/config values that would tempt a token workaround, use Convex **typed
  env** instead.
- **Typed env implementation:** variables are declared in
  `convex/convex.config.ts` (`defineApp({ env: ... })`) and surfaced by
  codegen as the typed `Env` + `env` export in `convex/_generated/server.{d.ts,js}`.
  Declared variables are now read via `env.<NAME>` (imported from
  `_generated/server`) instead of raw `process.env` in the runtime modules that
  use them:
  - `convex/accessReviewNotices.ts`, `convex/adminRefunds.ts`,
    `convex/digestActions.ts`, `convex/firstContactSla.ts`,
    `convex/notifications.ts`, `convex/instructorUploads.ts`
    (`RESEND_API_KEY`, `EMAIL_FROM_*`);
  - `convex/actions/resendMetrics.ts`,
    `convex/actions/resendSuppressionList.ts` (`RESEND_API_KEY`);
  - `convex/http.ts` (`RESEND_WEBHOOK_SECRET`, `INNGEST_EVENT_KEY`,
    `RESEND_API_KEY`, `EMAIL_FROM_TRANSACTIONAL`);
  - `convex/onboardingQuestionnaireActions.ts` (`INNGEST_EVENT_KEY`);
  - `convex/workspaceStorage.ts`, `convex/lib/b2WorkspaceUpload.ts`
    (`WORKSPACE_STORAGE_BUCKET_NAME`).
  `convex/waitlist.ts` already used typed `env` for Turnstile settings.
- **Why this works in dev/tests:** generated `env` aliases `process.env` in
  the Convex runtime, so `convex-test` mocks that set/delete `process.env`
  still drive the same values. Deploy-time validation and typo checking now
  come from the `convex.config.ts` declaration.
- **Adding a new variable later:** declare it in `convex/convex.config.ts`,
  run normal codegen/deploy (never hand-edit `_generated/`), and read it via
  `env.NAME`. `tests/unit/convex-typed-env-contract.test.ts` keeps the
  declaration, generated type, and runtime reads in sync and fails if
  `signJwt` usage appears.

## Local verification

```bash
pnpm install --frozen-lockfile
node scripts/check-convex-version.mjs
pnpm test:convex
pnpm test:unit
NODE_OPTIONS=--max-old-space-size=4096 pnpm --filter @mentorships/platform typecheck
pnpm typecheck
pnpm lint
```

`npx convex codegen` / deploy is intentionally not run from this lane when no
`CONVEX_DEPLOY_KEY` is present; committed `_generated/` artifacts remain
unchanged because the env declarations and schema did not change.

## Staging soak plan

This lane has no `CONVEX_DEPLOY_KEY_STAGING` or Vercel staging credentials, and
the change stays in an unmerged PR, so no live staging Convex deploy, schema,
function, environment, or secret change is performed here. The local staging
health checks and the exact live-deploy blocker are recorded in
`/tmp/opencode/step96-convex-152-staging-soak-report.md`.

After operator approval to merge the staging PR (merge to `staging` only, not
`main`):

1. Confirm CI (`typecheck-convex`, `typecheck-apps`, unit, Convex tests,
   build) is green on the merge commit.
2. Confirm `Deploy on Staging` succeeds and the `Staging Smoke` workflow passes
   against `staging.mentorships.huckleberry.art` with the merge SHA reported by
   `/api/health` (pinned staging deployment `hardy-alligator-227`).
3. Confirm the staging Convex deployment now runs the 1.52.0 CLI/functions
   (read-only dashboard/CLI check; no secret values in logs).
4. Soak for 24–48 hours while observing:
   - `/api/health` and integration health (`/email`, `/redis`, `/inngest`)
     remain healthy;
   - Convex logs have no elevated error/timeout rates on action/HTTP paths
     that read the migrated typed env vars (Resend sends, webhooks, Inngest
     questionnaire events, workspace storage presigning);
   - Stripe/PayPal test webhooks and Clerk auth read paths continue working;
   - no unexpected deployment schema/index confirmations or rollback loops.
5. If regressions appear, revert this upgrade on `staging` (do not touch
   production) and capture the failing Convex logs/dashboard deployment state
   before re-attempting.

No production promotion is part of this plan; that requires separate approval
after the staging soak.
