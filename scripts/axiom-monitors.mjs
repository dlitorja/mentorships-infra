#!/usr/bin/env node
/**
 * Provision the *remaining* Axiom monitors (A7–A9) without touching A1–A6.
 *
 * A1–A6 (error thresholds on the app/Inngest log stream) are already live in
 * the `ops-discord` notifier. This script only adds the gaps called out in
 * `docs/axiom-alerts-v2.md` §8:
 *
 *   A7  Inngest cron heartbeats stopped       (threshold, below 1 in 75m)
 *   A8  New log `source` value appeared       (new values, 30-day lookback)
 *   A9  New error `errorName` value appeared  (new values, 30-day lookback)
 *
 * Idempotency: existing monitors are matched by exact name and skipped. This
 * script never updates or deletes a monitor, so re-running after a partial
 * deploy cannot re-provision or overwrite a live one.
 *
 * Auth: `AXIOM_TOKEN` needs monitor read/write. Notifier create/list is not
 * required; the existing notifier id is passed in (or defaults to the one
 * recorded in the repo).
 *
 * Usage:
 *   AXIOM_TOKEN=... AXIOM_DATASET=... node scripts/axiom-monitors.mjs
 *   AXIOM_TOKEN=... AXIOM_DATASET=... node scripts/axiom-monitors.mjs --apply
 */

const API = (process.env.AXIOM_URL || "https://api.axiom.co").replace(/\/$/, "");
const token = process.env.AXIOM_TOKEN;
const dataset = process.env.AXIOM_DATASET;
// Not secret: the id of the `ops-discord` Discord notifier recorded in
// docs/axiom-alerts-v2.md. Override if the notifier is recreated.
const notifierId = process.env.AXIOM_NOTIFIER_ID || "M4xrzemJqn90Vk72qP";
const apply = process.argv.includes("--apply");

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

if (!token) fail("AXIOM_TOKEN is not set");
if (!dataset) fail("AXIOM_DATASET is not set");

const monitors = [
  {
    name: "A7 — Inngest cron heartbeats stopped",
    type: "Threshold",
    description:
      "No cron.heartbeat from any Inngest cron in 75 minutes. Inngest crons " +
      "emit one heartbeat at start (apps/platform/inngest/heartbeat.ts); zero " +
      "in 75m means the scheduler or the Inngest app stopped running, not " +
      "that one job failed. Per-job failures still appear as error logs.",
    aplQuery: `['${dataset}'] | where event == "cron.heartbeat" and ['context.runtime'] == "inngest" | summarize heartbeats = count()`,
    operator: "Below",
    threshold: 1,
    intervalMinutes: 60,
    rangeMinutes: 75,
  },
  {
    name: "A8 — New log source value",
    type: "NewValues",
    description:
      "A log source that has not appeared in 30 days. Catches a new " +
      "integration, a renamed source, or a typo that would otherwise silently " +
      "bypass the A1–A6 source-specific thresholds.",
    aplQuery: `['${dataset}'] | where isnotempty(source) | project source`,
    trackedValue: "source",
    lookbackDays: 30,
    backfillDays: 30,
    intervalMinutes: 30,
    rangeMinutes: 30,
  },
  {
    name: "A9 — New error type value",
    type: "NewValues",
    description:
      "A new error name in the error stream. Catches a first-seen exception " +
      "class before it reaches the A1/A6 volume thresholds.",
    aplQuery: `['${dataset}'] | where level == "error" | where isnotempty(['context.errorName']) | project error_name = ['context.errorName']`,
    trackedValue: "error_name",
    lookbackDays: 30,
    backfillDays: 30,
    intervalMinutes: 30,
    rangeMinutes: 30,
  },
];

async function axiom(path, init = {}) {
  const response = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body.message || body.error || response.status;
    throw new Error(`${init.method ?? "GET"} ${path} failed: ${message}`);
  }
  return body;
}

function payload(monitor) {
  const base = {
    name: monitor.name,
    description: monitor.description,
    type: monitor.type,
    aplQuery: monitor.aplQuery,
    intervalMinutes: monitor.intervalMinutes,
    rangeMinutes: monitor.rangeMinutes,
    notifierIds: [notifierId],
    notifyByGroup: false,
    skipResolved: false,
  };
  if (monitor.type === "Threshold") {
    return {
      ...base,
      operator: monitor.operator,
      threshold: monitor.threshold,
      alertOnNoData: false,
    };
  }
  return {
    ...base,
    trackedValue: monitor.trackedValue,
    lookbackDays: monitor.lookbackDays,
    backfillDays: monitor.backfillDays,
  };
}

async function main() {
  console.log(`Axiom monitor provisioning (${apply ? "APPLY" : "DRY RUN"})`);
  console.log(`Dataset: ${dataset}`);

  const existing = await axiom("/v2/monitors");
  const existingNames = new Set(
    (Array.isArray(existing) ? existing : existing.monitors ?? []).map(
      (monitor) => monitor.name,
    ),
  );

  let created = 0;
  for (const monitor of monitors) {
    if (existingNames.has(monitor.name)) {
      console.log(`○ exists, left untouched: ${monitor.name}`);
      continue;
    }
    if (!apply) {
      console.log(`○ would create: ${monitor.name} (${monitor.type})`);
      continue;
    }
    await axiom("/v2/monitors", {
      method: "POST",
      body: JSON.stringify(payload(monitor)),
    });
    created += 1;
    console.log(`• created: ${monitor.name}`);
  }

  console.log(
    apply
      ? `Done. ${created} new monitor(s).`
      : "Dry run only. Re-run with --apply to create the missing monitors.",
  );
}

main().catch((error) => fail(error.message));
