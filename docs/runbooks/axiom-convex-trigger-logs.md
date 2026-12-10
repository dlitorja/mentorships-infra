# Convex + Trigger.dev logs in Axiom

**Status:** Trigger.dev log export implemented behind environment variables (inert until
activated). Convex log streaming is **blocked on the Convex plan** — see
[Blockers](#7-blockers).
**Scope:** logs only. No schema change, no production data mutation.
**Related:** [`docs/axiom-alerts-v2.md`](../axiom-alerts-v2.md) (Axiom ingest + dataset mapping),
[`docs/runbooks/cron-inventory.md`](cron-inventory.md), `convex/heartbeats.ts`.

---

## 1. Goal and current state

Phase 1 heartbeat crons emit `cron.heartbeat` events, which answer **"did the job start?"**.
They do not answer **"why did it fail?"** because the actual output (console logs, thrown
errors, stack traces) never leaves the source system.

| Source | Today | Consequence |
| --- | --- | --- |
| Next.js `apps/platform`, `apps/marketing`, `apps/web` | `reportError` / `reportInfo` → Axiom ingest (`AXIOM_TOKEN` + `AXIOM_DATASET`) | Searchable in Axiom |
| Convex functions and crons | Convex dashboard log page (short retention), `npx convex logs` | Not in Axiom |
| Inngest crons (`apps/platform`) | Heartbeat event in Axiom, run output only in Inngest | Partial |
| Trigger.dev tasks and schedules (`src/trigger`) | Trigger.dev run log only | Not in Axiom |
| Edge Worker (`apps/edge-functions`) | Cloudflare console logs | Not in Axiom (out of scope) |

Convex and Trigger.dev are the two systems where a failed scheduled job is currently diagnosed by
opening a second dashboard and matching timestamps by hand.

## 2. Mechanism options

### Convex

| # | Option | Captures | Needs | Cost | Verdict |
| --- | --- | --- | --- | --- | --- |
| C1 | **Native Axiom log stream** (deployment settings → Integrations → Log Streams) | Every `function_execution` (status, duration, `error_message`, run reason — `cron` included) and every `console.*` line, including stack traces | Convex **Professional** plan; Axiom dataset + ingest token entered in the Convex dashboard | Plan uplift (Professional is **$25/developer/month**); no per-event charge beyond Convex plan, Axiom ingest volume | **Recommended, blocked** |
| C2 | Curated events via a scheduled action (same pattern as `convex/heartbeats.ts`) | Only events the code explicitly emits (e.g. `cron.completed` / `cron.failed` + message) | No plan change; reuses `AXIOM_TOKEN` / `AXIOM_DATASET` / `AXIOM_INGEST_URL` already in the Convex deployment env | One scheduled action per event (function calls + action compute) | Fallback if the plan stays Starter |
| C3 | Relay `npx convex logs` output from a long-lived host | Everything the CLI stream shows | An always-on process, deploy key, its own buffering/dedupe | Hosting + maintenance; no delivery guarantee | Rejected (fragile, duplicates, a second thing to monitor) |

Only **C1** satisfies "Convex function/cron logs in Axiom" without touching application code.
Convex [documents log streaming as a Professional entitlement](https://docs.convex.dev/production/integrations/log-streams);
[the pricing page](https://www.convex.dev/pricing) confirms **Log streaming: Professional only**.
`docs/runbooks/convex-backups.md` records that this project is on **Starter** (it is why the
B2 export exists), so C1 requires a plan change. That is a blocker, not something to work around
silently.

If the plan stays Starter, **C2** is the honest fallback: emit `cron.started` / `cron.completed` /
`cron.failed` events (with duration and error message) through the existing Axiom ingest path. It
makes failures visible and alertable but will never carry arbitrary `console.log` output — write
the monitor descriptions accordingly.

### Trigger.dev

| # | Option | Captures | Needs | Verdict |
| --- | --- | --- | --- | --- |
| T1 | **OTLP log exporter in `trigger.config.ts`** (`telemetry.logExporters`) | Every `console.*` and `logger.*` record from every task run, including scheduled runs; carries run/task/environment attributes | `@opentelemetry/exporter-logs-otlp-http` (pinned to Trigger's `sdk-logs` version); `AXIOM_TOKEN` + `AXIOM_DATASET` in the Trigger.dev environment | **Implemented, blocked on activation** |
| T2 | Poll the Trigger.dev API from Axiom/Convex | Run status and logs as returned by the API | A Trigger API key in a new place, a polling job, 30-day API retention | Rejected (new secret, weaker data, more moving parts) |

Trigger.dev's built-in export is OpenTelemetry-native and documented for Axiom
(`https://api.axiom.co/v1/logs`, `X-Axiom-Dataset`). The published plan comparison gates log
**retention** (1 day on Free, 30 days on Pro), not export; confirm the current plan before
activation. No Trigger.dev plan change is expected for T1.

Implementation: `resolveAxiomLogExportSettings()` in `src/axiom-log-export.ts`, wired into
`trigger.config.ts`. The exporter is constructed only when the environment is configured and is
**not** constructed when the values are missing or still the redacted `[SENSITIVE]` template
value, so a developer deploy or `trigger dev` cannot ship logs with a placeholder token.

## 3. Dataset mapping

Axiom's OTLP guidance is one dataset per signal type (logs stay separate from metrics). The
existing error datasets are the target for logs:

| Environment | Axiom dataset | OTLP logs endpoint |
| --- | --- | --- |
| Production | `mentorships-web-errors` | `https://api.axiom.co/v1/logs` |
| Staging | `mentorships-staging` | `https://api.axiom.co/v1/logs` |

The dataset name is **not** hardcoded: it comes from `AXIOM_DATASET` in each environment, exactly
like the app ingest path. `AXIOM_INGEST_URL` (or `AXIOM_URL`) overrides the Axiom edge domain when
the org uses a custom one; the endpoint is `{base}/v1/logs`.

Record shape differs by source. App events are flat (`source`, `level`, `message`, `context.*`).
Trigger.dev records are OTLP logs:

```
_time, body, severity_text, severity_number,
attributes.custom["ctx.task.id"], attributes.custom["ctx.run.id"],
attributes.custom["ctx.environment.type"], attributes.custom["ctx.project.ref"]
```

Confirm the exact promoted/flat field names against the dataset after the first batch lands —
Axiom promotes some attributes and maps non-standard ones under `attributes.custom`.

### Trigger.dev environment caveat

The repository deploys Trigger tasks manually to one Trigger.dev project/environment
(`proj_fvyorgaijayllujsxzgb`); there is no separate staging Trigger deployment in CI. A single
`AXIOM_DATASET` therefore applies to every run of that project, including runs triggered by the
staging app. Until trigger calls carry an environment tag, Trigger logs from staging-triggered
runs will land in the dataset chosen for the Trigger environment. Pick the production dataset
(`mentorships-web-errors`) for the long term and use `ctx.run.id` to trace back to the originating
call; add run tags in a follow-up if clean staging/production separation is needed.

## 4. Activation (operator, dashboard only)

Trigger.dev part (no code deploy required for the env values; they are read at worker start):

1. In the Trigger.dev dashboard, open the project environment used for deploys.
2. Add `AXIOM_TOKEN` — an Axiom API token with **ingest** permission on the target dataset. Reuse
   the existing ingest token; this is a new place the token lives, so it needs approval.
3. Add `AXIOM_DATASET` — `mentorships-web-errors` (production) or `mentorships-staging`
   (staging).
4. Optionally set `AXIOM_INGEST_URL` if the org uses a custom Axiom edge domain.
5. Run one scheduled task (or wait for one) and verify the records in Axiom with the queries in
   §5.

Do **not** add these to `syncEnvVars` in `trigger.config.ts`: `override: true` plus a developer
machine holding the redacted template would push `[SENSITIVE]` into the Trigger environment. The
dashboard is the source of truth, and the exporter already ignores the placeholder.

Convex part (blocked): after a Professional plan is active, add a log stream in the Convex
dashboard → deployment → Settings → Integrations → Log Streams → Axiom. Use the same dataset and
ingest token. No application code changes.

## 5. Verification queries

Trigger.dev task error burst (staging example):

```aql
['mentorships-staging']
| where _time > ago(30m)
// Trigger.dev sets severity_number (WARN=13, ERROR=17); severity_text casing
// follows the console method ("Error", "Warn"), so filter on the number.
| where severity_number >= 13
| summarize events = count() by task = tostring(['attributes.custom']['ctx.task.id'])
| order by events desc
```

Single run trace (replace the run id from the Trigger dashboard):

```aql
['mentorships-staging']
| where _time > ago(7d)
| where tostring(['attributes.custom']['ctx.run.id']) == "<run_id>"
| project _time, severity_number, body
| order by _time asc
```

How to diagnose a missing run:

- **Convex crons (once C1 is enabled):** a `cron.heartbeat` with no matching function-execution or
  error record for the same window means the job never produced logs; a heartbeat followed by an
  error record means it ran and failed.
- **Trigger.dev schedules:** there is no heartbeat today, so a run that never started is only
  visible in the Trigger.dev run history. The Axiom records answer "why did the run that started
  fail?", not "did it start?".

Candidate monitor (only create after data is present; single dataset because Axiom monitors are
scoped to one dataset):

```aql
['mentorships-web-errors']
| where _time > ago(15m)
| where severity_number >= 17
| summarize errors = count() by task = tostring(['attributes.custom']['ctx.task.id'])
| where errors >= 1
```

## 6. Rollback

- Trigger.dev: remove `AXIOM_TOKEN` (or `AXIOM_DATASET`) from the Trigger environment. The
  exporter is not constructed on the next worker start; no code deploy needed.
- Code rollback: revert the `telemetry` block in `trigger.config.ts` and the dependency, then
  redeploy Trigger tasks.
- Convex (once enabled): delete the log stream in the Convex dashboard. No code change.

## 7. Blockers

1. **Convex log streaming requires the Professional plan ($25/developer/month).** The repo
   records the deployment on Starter, and log streaming is not part of Starter/Free. This blocks
   the Convex half of the goal. Decide: upgrade, or accept the C2 curated-events fallback (not
   implemented here).
2. **Trigger.dev activation adds the existing Axiom ingest token to the Trigger.dev environment.**
   No new credential is minted and the code is inert until it is set, but it is a new secret
   surface and needs explicit approval before the dashboard change. Until then no Trigger logs
   reach Axiom.
3. **Trigger environment separation.** One Trigger.dev environment serves both app environments,
   so Trigger logs cannot be routed per app environment without run tags. This is a limitation of
   the current topology, not a blocker for shipping logs.

## 8. Cost and volume

- Convex Professional: **$25/developer/month** (flat, includes log streaming). No additional
  per-log charge from Convex beyond the plan; Axiom bills ingest/storage on its own plan.
- Trigger.dev: export is part of the existing plan; the cost is Axiom ingest of task logs. Sampling
  or dropping noisy task output is an Axiom-side concern (dataset retention/plan), not a Trigger
  setting.
- C2 fallback: one extra scheduled action per emitted event (normally two per cron run: started
  and completed/failed). At the current cadence (the busiest Convex cron is every 5 minutes) this
  is tens of function calls per hour — visible in Convex usage, effectively free at this volume.

## 9. Out of scope

- Cloudflare Worker logs (`apps/edge-functions`).
- Trigger.dev cron heartbeats (the schedules have no `cron.heartbeat` equivalent; they rely on
  run history). Worth a follow-up if schedule non-execution must alert in Axiom.
- Inngest function logs beyond the existing heartbeat events.
