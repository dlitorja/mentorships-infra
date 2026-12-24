import type { Env } from "../env";

/**
 * Cloudflare Workers Paid prep flags.
 *
 * Every feature is doubly guarded: the master kill switch must be exact
 * "true" and the feature flag must be exact "true". Defaults live in
 * wrangler.jsonc and are all "false"; missing/blank/unknown values fail
 * closed. No live D1/Queues/Cron resource exists until an approved operator
 * provisions it and flips these flags in an approved environment.
 */
export type PaidFeature =
  | "captures"
  | "queues"
  | "replay"
  | "cron"
  | "retention"
  | "dualWrite"
  | "cutover";

const FEATURE_FLAG: Record<PaidFeature, keyof Env> = {
  captures: "WORKERS_PAID_CAPTURES_ENABLED",
  queues: "WORKERS_PAID_QUEUES_ENABLED",
  replay: "WORKERS_PAID_REPLAY_ENABLED",
  cron: "WORKERS_PAID_CRON_ENABLED",
  retention: "WORKERS_PAID_RETENTION_ENABLED",
  dualWrite: "WORKERS_PAID_DUAL_WRITE_ENABLED",
  cutover: "WORKERS_PAID_CUTOVER_ENABLED",
};

export function isPaidMasterEnabled(env: Env): boolean {
  return env.WORKERS_PAID_ENABLED === "true";
}

export function isPaidFeatureEnabled(env: Env, feature: PaidFeature): boolean {
  if (!isPaidMasterEnabled(env)) return false;
  return env[FEATURE_FLAG[feature]] === "true";
}
