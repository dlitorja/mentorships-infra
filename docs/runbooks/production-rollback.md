# Production rollback — platform app and Convex

**Status:** draft, not yet exercised in an incident.
**Scope:** `apps/platform` (Vercel project `mentorships-infra-platform`) and the production Convex deployment `fine-bulldog-260`.
**Not covered:** marketing (`mentorships-infra-marketing`), huckleberry-drive (`mentorships-infra-huckleberry-drive`), Clerk, Stripe/PayPal dashboards, DNS. Those each have their own rollback path.

A Vercel rollback only moves the app alias. It does **not** roll back Convex functions, schema, or data. Decide first whether the bad release is app-only, Convex-only, or both.

---

## 1. Decide: roll back or roll forward

| Situation | Prefer | Why |
|---|---|---|
| App-only regression (UI, route, server bundle) and the previous deployment is known good | **Roll back** | Alias switch takes seconds; no rebuild |
| Convex function regression, no schema/data change | **Revert and redeploy Convex** | Convex has no alias rollback; the revert is the rollback |
| Destructive or already-applied schema/data migration | **Roll forward**, or restore data first | Old app code may not understand the new schema; a blind rollback can corrupt writes |
| Bad change spans app + Convex | **Roll back the app and revert Convex together** | Old app must talk to compatible functions |
| Fix is small, tested, and faster than a rollback | Roll forward | Avoids two more deploys |

Never roll back across a schema drop/rename without a data plan. This repo uses widen–migrate–narrow for exactly that reason.

---

## 2. Known production topology

| Item | Value |
|---|---|
| Vercel project | `mentorships-infra-platform` (`prj_Qcxbu6iZDxeUibBLGaydhOQ916pB`) |
| Platform build root | `apps/platform` |
| Production branch | `main` |
| Production domain today | `dev.mentorships.huckleberry.art` |
| Vercel domain | `mentorships-infra-platform.vercel.app` |
| Staging domain | `staging.mentorships.huckleberry.art` (custom environment) |
| Convex production deployment | `fine-bulldog-260` |
| Convex production key | GitHub secret `CONVEX_DEPLOY_KEY` (also in the local prod env and Trigger.dev) |
| Convex deploy workflow | `.github/workflows/convex-deploy.yml` |
| App deploy/verification | `.github/workflows/deploy-on-main.yml` |
| Health endpoint | `https://dev.mentorships.huckleberry.art/api/health` |

`mentorships.huckleberry.art` currently serves the marketing project, not the platform. Do not use an apex health result as proof of a platform rollback until the customer cutover has happened.

The platform project may have two READY production deployments for the same commit (a Git-integration build and a deploy-hook build). Pick the deployment for the intended commit; do not select a preview or a staging deployment.

---

## 3. Roll back the app on Vercel

### 3.1 Identify the last good deployment

- Dashboard: Vercel → `mentorships-infra-platform` → **Deployments** → filter **Production**.
- Find the last READY production deployment **before** the bad commit. Confirm its `githubCommitSha`.
- Do not use “Redeploy” on the bad commit; that rebuilds the same code.

CLI (when authenticated):

```bash
vercel list mentorships-infra-platform --environment production
vercel inspect <deployment-url-or-id>
```

### 3.2 Switch production traffic

Preferred, explicit target (Pro plan allows any previous production deployment):

```bash
vercel rollback <previous-deployment-url-or-id>
vercel rollback status
```

Dashboard equivalent: open the chosen production deployment and use **Instant Rollback** / **Promote to Production**. This is a routing change; it does not rebuild.

Then confirm the alias:

```bash
curl -s https://dev.mentorships.huckleberry.art/api/health
```

The `commit` field must equal the rolled-back deployment's SHA.

### 3.3 Important: Vercel rollback is temporary

Vercel rollback moves the alias, but `main` still points at the bad commit. The next push/deploy will put the bad code back unless you revert it in git. Complete section 5 for a durable rollback.

---

## 4. Convex

### 4.1 Did the bad release include `convex/`?

Check:

```bash
git diff --stat <last-good-sha>..<bad-sha> -- convex/
```

If there are no `convex/` changes, the Vercel rollback is sufficient for the app; skip to verification.

If there are Convex changes, the production deployment `fine-bulldog-260` already has them. A Vercel rollback alone leaves the new functions/schema live.

### 4.2 Rollback = revert + redeploy

Convex has no alias rollback. The supported rollback is:

1. Revert the offending commit on a branch cut from `staging` (or the smallest revert PR that restores the last-good Convex tree).
2. Merge through `staging` and promote to `main` via the normal PR path.
3. `.github/workflows/convex-deploy.yml` runs on `main` for `convex/` changes and deploys with `CONVEX_DEPLOY_KEY` and `CONVEX_DEPLOYMENT=production`.

Emergency manual path only when the normal path is unavailable:

```bash
# From the reverted tree, with the production key loaded in the shell.
# Never use the staging key here.
CONVEX_DEPLOYMENT=production npx convex deploy --yes
npx convex codegen
```

If codegen changes `convex/_generated`, commit those artifacts before the app deploy.

### 4.3 Schema and data

- A revert does not undo writes that already happened.
- If the bad release dropped/renamed a field or table, do not deploy old code blindly; restore/backfill data first.
- Use `convex-database-backup` / B2 backups for recovery; data restore is a separate, reviewed operation.
- For widen–migrate–narrow, the old code path can usually stay live while data is repaired; prefer that over a destructive revert.

---

## 5. Make the rollback durable

The safe default is revert on `staging` → verify on staging → promote to `main` through the normal reviewed PR/merge path. A narrow, explicitly approved selective-promotion exception exists for staging-equivalent changes (see [`deploy-promotion.md`](./deploy-promotion.md)) and still requires normal checks/review; never use direct `main` pushes, force pushes, admin bypass, or branch-protection edits.

1. Open a revert PR on `staging` with the incident link, the bad SHA, and the rollback reason.
2. Verify on staging (`staging.` health + the affected flow).
3. Promote `staging` → `main` with a merge commit; let `deploy-on-main.yml` run.
4. Confirm:
   - `dev./api/health` → `commit` is the new merge commit, `environment: "production"`, `convexDeployment: "fine-bulldog-260"`, `convexDeploymentMismatch: false`
   - the affected route/flow works
   - no new 5xx/alert spike
5. Sync `staging` with `main` using a normal merge commit so the next promotion
   stays compatible (branches can diverge under the approved selective-promotion
   exception; do not rewrite history or force):
   ```bash
   git fetch origin
   git switch staging
   git merge --no-edit origin/main
   git push origin staging
   ```

The Vercel alias should now point at a deployment built from the reverted `main`, not remain pinned to an old deployment.

---

## 6. Verification checklist

- [ ] Vercel alias serves the intended deployment/SHA (`/api/health.commit`)
- [ ] `environment` is `production`
- [ ] `convexDeployment` and `convexClientDeployment` are `fine-bulldog-260`; `convexDeploymentMismatch` is `false`
- [ ] `curl -I https://dev.mentorships.huckleberry.art/` returns 200
- [ ] Sign-in, dashboard, workspace, and the affected checkout/refund path behave
- [ ] If Convex changed: the affected Convex query/mutation works and logs show no new errors
- [ ] Trigger.dev/Inngest background jobs are running the expected code (they are not rolled back by Vercel)
- [ ] Alert channel shows recovery, not a new failure class

`/api/health` does not report the Convex function revision. For Convex-only verification, exercise the affected function and check Convex logs/dashboard; `npx convex codegen` proves the key/auth path but not runtime behavior.

---

## 7. Rollback vs roll forward — quick rules

- **Roll back** when production is broken, the change is app-only or Convex-only without destructive schema changes, and the previous artifact is compatible.
- **Roll forward** when data/schema has moved, a rollback would make writes invalid, or the fix is small and already tested.
- **Never** use a Vercel rollback to “undo” a Convex schema change. Revert the Convex code and repair data deliberately.
- **Never** leave the alias on an old deployment while `main` still carries the bad commit; that is an outage waiting for the next deploy.

---

## 8. After the incident

Record in the incident/Linear issue:

- bad SHA and deployment ID/URL
- last-good SHA and deployment ID/URL
- whether Convex changed
- the exact commands used
- health output (commit/environment/Convex slug)
- the revert PR and promotion merge commit
- any data repair or follow-up
