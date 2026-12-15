# Trigger.dev deploy (staging → production)

How a change under `src/trigger/` reaches the Trigger.dev project
`proj_fvyorgaijayllujsxzgb`. Trigger.dev is **not** deployed by Vercel, GitHub
Actions, or `deploy-on-main.yml`; a human or agent runs the CLI. That makes the
staging-first rule a procedure you have to follow deliberately.

Related: [`deploy-promotion.md`](./deploy-promotion.md) (the app-side flow),
[`cron-inventory.md`](./cron-inventory.md) (schedules),
[`axiom-convex-trigger-logs.md`](./axiom-convex-trigger-logs.md) (log export).

## 1. Current versions

| Piece | Version |
| --- | --- |
| `@trigger.dev/sdk` | `4.9.7` (pinned exactly in `package.json` and `src/trigger/package.json`) |
| `@trigger.dev/build` | `4.9.7` |
| CLI | `npx trigger.dev@4.9.7` — must match the SDK; requires Node.js >= 22.22 |
| Runtime | `node-24` (Node 24.24.0 since 4.9.6) |

The SDK and build packages use exact versions, not `^`, so a deploy cannot pick
up a newer release than the one that was tested. The CLI version is passed on
the command line for the same reason.

`@opentelemetry/exporter-logs-otlp-http` is also pinned exactly and must match
the version `@trigger.dev/core` depends on. 4.9.6/4.9.7 use OTEL `0.219.0`; the
exporter was `0.218.0` on 4.5.x. Bump both together — an exporter built against
a different `sdk-logs` instance breaks the `LogRecordExporter` type and the log
parity with Axiom.

## 2. Authentication — short-lived deploy keys

Trigger.dev issues **deploy-only** keys that expire quickly (currently within
two hours). They are not stored in this repo and are not the environment's
long-lived secret key.

```bash
export TRIGGER_ACCESS_TOKEN='<deploy-only-key>'   # never commit, never echo
```

- Run the deploy promptly after the key is issued. An expired key fails with
  401 and there is no refresh.
- Never put the key in `.env`, `.env.local`, a PR body, a commit message, or a
  CI log. `syncEnvVars` deliberately strips `TRIGGER_*` names, but the key is
  read from the shell, not from the project env.
- With no key and a previous CLI login, `trigger deploy` falls back to the
  stored profile. **Without either it still prints "Deploying to prod" before
  asking you to log in** — the default target is production. Always pass
  `--env staging` on the first command so an accidental login cannot promote
  straight to prod.

## 3. Staging first

```bash
cd /path/to/mentorships-infra
git switch staging
git pull

npx trigger.dev@4.9.7 deploy --env staging \
  --external-id "$(git rev-parse HEAD)" \
  --dry-run
```

`--dry-run` builds nothing remotely but shows the project, environment, tasks,
and synced env names. It needs a valid key and still contacts the API.

Then the real deploy:

```bash
npx trigger.dev@4.9.7 deploy --env staging \
  --external-id "$(git rev-parse HEAD)"
```

- `--external-id` makes the deploy idempotent: re-running the same commit
  returns the existing version instead of building twice. Use the commit SHA.
- Do **not** pass `--force` unless you intend to rebuild the same SHA.
- Do **not** pass `--skip-sync-env-vars` for a normal deploy; it exists for
  emergency recovery when the local env is known-bad.
- `--skip-promotion` deploys a version without making it current. Use it only
  when you want to inspect a build before switching traffic.

Verify on staging:

1. The deploy output lists every task, including scheduled ones, and the
   runtime is `node-24`.
2. In the Trigger.dev dashboard, staging **Deployments** shows the new version
   as current and the commit SHA as the external id.
3. Run the affected task manually once (Test page) and confirm it succeeds.
4. For a scheduled task, confirm **Schedules** still lists it with the expected
   cron and timezone. A new task needs a schedule attached; a code-only deploy
   does not create one.
5. Check the Axiom dataset for the staging environment if `AXIOM_TOKEN` /
   `AXIOM_DATASET` are set there (see the log-export runbook). Absence is
   expected when the exporter is inert.

## 4. Promotion to production

Only after the staging deploy is verified and the code is merged to `main`
through the normal `staging` → `main` promotion:

```bash
npx trigger.dev@4.9.7 deploy --env prod \
  --external-id "$(git rev-parse HEAD)"
```

Then repeat the verification against the production environment. For a runtime
security upgrade, the point of the deploy is that **existing deployments keep
their old Node version**, so the patch only applies after a redeploy of the new
version — a code merge alone does not patch running tasks.

## 5. Environment variables

`trigger.config.ts` uses `syncEnvVars` with `override: true` semantics, guarded
by "only emit when the local value is non-empty". Consequences:

- A deploy from a machine without a secret leaves the dashboard value
  untouched; it does not clear it.
- A deploy from a machine with a **stale but present** value overwrites the
  dashboard value. Bucket configuration is therefore opt-in behind
  `SYNC_BUCKET_ENV_TO_TRIGGER=1`.
- `NEXT_PUBLIC_URL` is validated: a non-absolute or `[SENSITIVE]` value is
  skipped with a warning and the dashboard value is kept.
- Env var names starting with `TRIGGER_` are stripped by the platform. Use a
  different name (e.g. `CONVEX_TRIGGER_CALLBACK_SECRET`).
- Workspace Storage tasks read `WORKSPACE_STORAGE_B2_KEY_ID` /
  `WORKSPACE_STORAGE_B2_APPLICATION_KEY` (preferred) and fall back to
  `B2_KEY_ID` / `B2_APPLICATION_KEY` while the scoped key rolls out. The
  scoped pair is synced only when present locally (redacted and template
  placeholders such as `[SENSITIVE]` / `<COPY_FROM_BITWARDEN>` are skipped
  with a warning), so export it from Bitwarden at deploy time or set it in
  the dashboard. Drive tasks continue to use `B2_*`. Full inventory and
  rotation plan: [`b2-credentials.md`](./b2-credentials.md).

Prefer setting a secret in the Trigger.dev dashboard rather than on a local
machine. The CLI has no `env set` command for blocked names.

## 6. Rollback

Trigger.dev keeps prior deployment versions. Roll back by promoting the
previous version in the dashboard (**Deployments → previous version →
Promote**), or deploy the reverted commit from `staging` through the same flow.
There is no `--rollback` flag. A rollback is not verified until the affected
task has run once on the restored version.

## 7. Failure modes

| Symptom | Cause / fix |
| --- | --- |
| `401` / "You must login" | Key missing or expired (2h). Re-issue; do not fall back to a personal login for a production deploy. |
| Deploy targets prod unexpectedly | No `TRIGGER_ACCESS_TOKEN` and no `--env`. Always pass `--env staging` first. |
| Build fails on the OTEL exporter type | `@opentelemetry/exporter-logs-otlp-http` and `@trigger.dev/core`'s `sdk-logs` are on different versions. Pin both. |
| Task missing after deploy | `dirs: ["./src/trigger"]` only picks up exported tasks in that tree; check the task is exported and the file is under `src/trigger/`. |
| Schedule did not change | Code deploys do not edit schedules. Update the schedule in the dashboard or via the schedules API. |
| Env value reverted | A local deploy pushed a stale value. Restore it in the dashboard. |
