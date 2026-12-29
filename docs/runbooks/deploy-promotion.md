# Deploy promotion — staging → production

How code moves from a feature branch to the buyer-facing site, and how to roll
it back. Topology and the one-time setup live in
[`environment-cutover.md`](./environment-cutover.md); this card is the routine
operator procedure.

| Branch | Environment | Host | Credentials |
| --- | --- | --- | --- |
| feature branches | Vercel Preview | preview URL | Preview set (never production) |
| `staging` | Vercel custom environment `staging` | `staging.mentorships.huckleberry.art` | Clerk dev, Stripe **test**, PayPal **sandbox**, staging Convex |
| `main` | Vercel Production | `mentorships.huckleberry.art` | live keys, production Convex |

`main` is production and deploys on merge through `deploy-on-main.yml`.
`staging` is the QA gate; nothing is promoted without first running on it.

## Prerequisites (one-time, W7b)

1. Second Convex project for staging; add `CONVEX_DEPLOY_KEY_STAGING` to GitHub
   secrets and the staging variable set to Vercel.
2. Vercel custom environment `staging` bound to the `staging` branch, with the
   staging variable set from `environment-cutover.md` §3.
   `NEXT_PUBLIC_URL=https://staging.mentorships.huckleberry.art` is mandatory —
   otherwise every email links to production.
3. Optional: `VERCEL_STAGING_PLATFORM_DEPLOY_HOOK_URL` (hook bound to the
   `staging` branch) if the Git integration does not create the staging
   deployment; `VERCEL_STAGING_URL` repository variable for the automatic
   health check in `deploy-on-staging.yml`.
4. Branch protection (main and staging): require a PR and block direct pushes,
   force pushes, and deletions. As observed on 2026-12-23 with strict/up-to-date
   checks:
   - `main` requires `Review Gate` and `Fast-forward guard`.
   - `staging` requires `convex-codegen`, `typecheck-apps`, `typecheck-convex`,
     `build-apps`, `Review Gate`, and `Fast-forward guard`.
   The observed review settings are `required_approving_review_count: 0`,
   `require_code_owner_reviews: false`, and `enforce_admins: false` on both
   branches. Repo policy still forbids admin/force/bypass and direct pushes; do
   not treat those observed settings as permission to bypass the required
   checks. Enabling stricter review/admin enforcement is a separate maintainer
   branch-protection decision, not a docs or code change.
5. `dev.mentorships.huckleberry.art` is a permanent 301 to production; it must
   never serve staging (customers have it bookmarked).

### Fresh staging bootstrap (one-time, after the project exists)

The first provisioning run needed these fixes; do them before the first
sign-in/smoke test.

1. **Clerk dev instance → `convex` JWT template.** Convex auth fails with
   "JWT template not found" until the template exists (Convex preset, same as
   production). Add it before the first `/api/auth/sync`.
2. **Clerk dev webhook.** Point the `user.created`/`user.deleted` endpoint at
   `https://staging.mentorships.huckleberry.art/api/webhooks/clerk` and copy its
   signing secret (`CLERK_WEBHOOK_SIGNING_SECRET`) into Vercel staging and Convex
   staging.
3. **First admin.** Put the operator's email in `ADMIN_EMAILS` (Vercel staging
   **and** Convex staging) **before** their first sign-in: `syncUser` seeds an
   allowlisted email as admin on insert. `/api/auth/sync` then mirrors that
   Convex admin role into Clerk `publicMetadata.role`, because the middleware
   and admin layout gates read Clerk; sign out/in once if the session claims
   were minted before the mirror. Convex is authoritative: a Clerk-side
   demotion is applied to Convex by the Clerk webhook, and the next sync then
   mirrors `student` rather than re-granting admin. If a student row was already created, promote
   it once in the Convex dashboard (`users.role = "admin"`) — later syncs never
   elevate an existing row, but the next `/api/auth/sync` will mirror it to
   Clerk. `/api/admin/convex/seed-role` is the alternate path when no row exists
   and the Clerk user has `publicMetadata.role = "admin"`.
4. **Instructors need a linked Clerk user.** A seeded instructor row is enough
   for products, but onboarding emails resolve the instructor through their
   Clerk account. Invite/accept an instructor login before treating onboarding
   email as testable.
5. **Staging email is a separate Resend setup.** Use a verified staging
   subdomain with `EMAIL_FROM_STAGING`; never add the production domain to a
   different team (Resend transfers it). If that team has no templates, set
   `EMAIL_USE_TEMPLATES=false` and use inline content. Copy DKIM values with the
   copy control — the dashboard table elides the middle of the key.
6. **Feature gaps are expected.** Trigger.dev staging, B2/storage, Daily,
   Google, Kajabi and FOLDERS may be unset on staging; a smoke test should not
   treat those as regressions.

## Feature work

1. Branch from `staging` (not `main`): `git switch staging && git pull`.
2. Open the PR against `staging`. CI (`CI` + `Tests`) runs on PRs targeting
   `staging`.
3. Merge after review. `deploy-on-staging.yml` deploys the staging Convex
   functions, lets the Vercel custom environment build the app, and (when
   `VERCEL_STAGING_URL` is set) waits for `/api/health` on the staging host.

## Promotion

### Normal path (`staging` → `main`)

1. Confirm the staging head is the code you want and it is deployed:
   - the `Deploy on Staging` run for that SHA is green;
   - `staging.` was smoke-tested with test credentials (purchase, fulfilment,
     refund); the checklist for risky changes is on the PR.
2. Open the promotion PR: `staging` → `main`.
   `Fast-forward guard` fails unless the source is `staging` and `main` is an
   ancestor of the PR head. Fix with `git switch staging && git merge origin/main`
   if it fails.
3. Merge with **Create a merge commit**. Do not squash or rebase: preserving
   the staging commits is what keeps "tested code = released code".
4. Sync `staging` back to `main` so the next promotion is still
   fast-forward-compatible:
   ```bash
   git fetch origin
   git switch staging
   git merge --no-edit origin/main   # the promotion merge commit
   git push origin staging
   ```
   (`main` must be an ancestor of `staging`; a plain `git merge` of the
   promotion commit is enough because the code tree did not change.)
5. `deploy-on-main.yml` runs after CI on `main`, triggers the project deploy
   hooks when the Git integration has not already deployed the SHA, and
   verifies `dev.`, `mentorships.` and `drive.` serve that SHA. A red run there
   means production is not serving the merge.

Normal promotion is the default route and still requires a PR from `staging` to
`main`, normal checks/review, and a merge commit. If `staging` and `main` have
diverged, merge `origin/main` into `staging` normally (do not assume a literal
fast-forward is always possible). Never use direct `main` pushes, force pushes,
admin bypass, or branch-protection edits.

### Selective promotion exception (narrow, explicitly approved ONLY)

A narrow selective-promotion path exists for explicitly approved changes whose
diff is already reachable from `origin/staging`. It is not a shortcut around
review, CI, staging verification, or approval.

- **Authorization / history:** Gate G1/G2 (2026-12-19); Step 87 (2026-12-20)
  allowed `convex/schema.ts`, `convex/_generated/**`, and `docs/runbooks/**`
  within the existing caps; Step 100 (2026-12-22) added the exact `.env.example`
  and Next.js #1350 package/lock paths listed below. Each use still requires
  explicit maintainer/Dee approval and a live guard pass.
- **Branch / label / base:** same-repo head branch matching
  `^promote/selective-q[0-9]+-[a-z0-9][a-z0-9-]*-[0-9]{8}$`, with the exact
  maintainer-applied `selective-promotion` label. The PR base must be current
  `origin/main`, and `origin/main` must be an ancestor of the PR head. A stale
  PR base or ancestry fails closed.
- **Commits / patch-id / caps:** commits between `origin/main` and the PR head
  must be linear single-parent commits (no merge or root commits), each with
  stable and verbatim `git patch-id` matching a commit reachable from current
  `origin/staging` (first-parent diffs of staging merge commits are included).
  Caps: at most 50 files and 10,000 changed lines, no binary files. Guard label
  pagination and current-main/ancestry checks fail closed. The guard does not
  merge.
- **Allowed / denied paths:** the guard checks every changed path against the
  exact allowlist before deny patterns. Exact allowed exceptions are:
  `.env.example`, `package.json`, `apps/home/package.json`,
  `apps/huckleberry-drive/package.json`, `apps/marketing/package.json`,
  `apps/platform/package.json`, `apps/web/package.json`,
  `packages/db/package.json`, `packages/ui/package.json`, and `pnpm-lock.yaml`.
  Step 87 allows `convex/schema.ts`, `convex/_generated/**`, and
  `docs/runbooks/**` within the same caps. Remaining denials include
  `.github/**`, other/nested `.env*` and `deploy-prod.env.example`, other
  `package.json`/lockfiles/workspace files, `vercel.json`,
  `convex/auth.config.*`, `AGENTS.md`, and `docs/greptile-cost-policy.md`. The
  `.github/**` denial includes the self-protected helper
  `.github/scripts/check-fast-forward-guard-policy.py` and workflow; CODEOWNERS
  (`/.github/ @dlitorja`) is advisory unless the maintainer enables Code Owner
  review (currently observed disabled).
- **Checks:** all normal checks and reviews still apply (`Review Gate`,
  `Fast-forward guard`, CI/Tests, build/typecheck, Vercel/Snyk). Guard changes
  cannot ride the selective path; a guard-only main bootstrap is an explicit
  emergency exception requiring maintainer/Dee approval, normal review/checks,
  a documented old-guard failure, and a one-time override of only
  `Fast-forward guard` after everything else is green — never force/admin,
  direct `main` pushes, or branch-protection edits. Precedent: #1356/#1359.
- **After selective promotion:** sync `origin/main` into `staging` with a normal
  merge commit so staging history stays aligned with what production runs.

## Hotfix

There is no hotfix path around staging:

1. Open the smallest possible PR against `staging`, with the failing test or a
   reproduction in the description.
2. Verify on `staging.` (test credentials; never live).
3. Promote with the normal procedure. If the fix is urgent, say so in the PR
   and merge the promotion as soon as `Fast-forward guard`, `Review Gate`, `CI`
   and `Tests` are green.

Do not push directly to `main`; branch protection blocks it.

## Rollback

Prefer a revert over moving a tag: rollbacks must be reviewable.

- **App only:** in Vercel, promote the previous production deployment for the
  affected project (`vercel rollback <deployment-url>` or Dashboard →
  Deployments → Promote). This moves the alias without a rebuild and takes
  seconds. It does **not** roll back Convex functions.
- **Convex regression:** revert the offending commit on `staging`, promote it
  through the normal path. `convex deploy` is not reversible by alias; the
  revert is the rollback.
- **Both:** revert on `staging`, verify on `staging.`, promote, then confirm
  `deploy-on-main` verifies the aliases. The revert is the record.

After a rollback, run the same smoke tests that caught the problem; a rollback
that is not verified is an unverified deploy.

## Failure modes

- **`Fast-forward guard` fails:** on the normal path, the PR is not from
  `staging`, or `main` has a commit staging does not — merge `origin/main` into
  `staging`, resolve, push, wait for CI, and re-run the guard. On the selective
  path, check the branch regex, exact `selective-promotion` label, current-main
  base/ancestry, linear single-parent commits, stable+verbatim patch-id match
  to current `origin/staging`, 50-file/10,000-line/no-binary caps, and denied
  paths; update/rebase the selective branch onto current `main` normally and
  re-run checks (no force/admin/bypass). A guard-only main bootstrap is handled
  only as documented under the explicit bootstrap exception.
- **`staging` pushes deploy nothing:** the custom environment or hook is not
  configured yet. Check the `Deploy on Staging` warning; complete W7b before
  relying on the branch.
- **Staging emails link to production:** `NEXT_PUBLIC_URL` is wrong for the
  custom environment. Fix it, redeploy, and re-test one email.
- **Production alias serves an old SHA:** `deploy-on-main.yml` fails at
  "Verify production aliases serve this commit"; inspect the Vercel deployment
  state and re-run the workflow before declaring the release live.
- **Inngest Production app URL points at a Preview deployment:** checkout
  fails with a provider 404 even though `/api/health/stripe` says live. The
  Vercel integration chooses the Inngest environment by signing key; a shared
  Production+Preview `INNGEST_SIGNING_KEY` lets a Preview deploy sync its URL
  into Production, so workers run with Preview (test) keys. Check
  `/api/health/inngest` (503 on host mismatch), set
  `INNGEST_SERVE_ORIGIN=https://dev.mentorships.huckleberry.art` in
  **Production only**, give Preview its own Inngest environment/signing key (or
  remove the Preview integration), remove duplicate installations, then resync
  the app. Re-check the URL after the next Preview deploy.
- **Production deploys are READY but every route is 500:** the alias check
  passes because the domain points at the commit; the runtime is what failed.
  `deploy-on-main.yml` now ends with **Verify production health**, which polls
  `/api/health` until it reports `healthy` **on this exact commit** and fails
  the run after 5 minutes otherwise. The 2026-12-05 incident was a malformed
  Production `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (valid-looking `pk_live_`
  prefix, one character short) baked into the build; Clerk init threw on every
  route. Env changes are inert until the next build, so the bad value only
  surfaced on the following deploy.
- **After splitting or recreating any `NEXT_PUBLIC_*` value:** env edits do
  not affect existing deployments (the value is inlined at build time). Compare
  the new row against the source dashboard value (prefix and length), then
  trigger a build and check `/api/health` before calling the split done. A
  malformed publishable key fails only at Clerk init, not at `next build`.
