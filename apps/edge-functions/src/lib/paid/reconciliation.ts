import type { Env } from "../env";
import { getCaptureRetentionDays } from "./captures";
import { isPaidFeatureEnabled, isPaidMasterEnabled } from "./flags";
import { getWebhookRetryMaxAttempts } from "./webhook-queues";

export const MAX_QUEUE_CLAIM_CLEANUP_PER_RUN = 500;

/**
 * Cloudflare Workers Paid staging prep: scheduled reconciliation and health
 * snapshot. Default-off and fail-closed. Never calls D1 unless
 * WORKERS_PAID_ENABLED=true and WORKERS_PAID_CRON_ENABLED=true. Retention
 * pruning additionally requires WORKERS_PAID_RETENTION_ENABLED=true.
 *
 * Only bounded aggregate metadata is read; no payloads/PII/secrets.
 */

export type ScheduledReconciliationResult = {
  ran: boolean;
  reason?:
    | "disabled"
    | "d1_not_configured"
    | "d1_error"
    | "retention_disabled";
  scheduledTime: number;
  now: number;
  cron?: string;
  totalCaptures?: number;
  expiredCaptures?: number;
  deletedExpired?: number;
  retryCaptures?: number;
  deadLetterCaptures?: number;
  reconciliationCaptures?: number;
  deletedExpiredClaims?: number;
  healthy?: boolean;
};

export type PaidHealthSnapshot = {
  enabled: boolean;
  features: Record<
    | "captures"
    | "queues"
    | "replay"
    | "cron"
    | "retention"
    | "dualWrite"
    | "cutover",
    boolean
  >;
  bindings: {
    captureDb: boolean;
    retryQueue: boolean;
    deadLetterQueue: boolean;
    retryStateDb: boolean;
  };
  captureRetentionDays: number;
  queueMaxAttempts: number;
};

type CountRow = { count?: unknown; kind?: unknown };

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function getPaidHealthSnapshot(env: Env): PaidHealthSnapshot {
  return {
    enabled: isPaidMasterEnabled(env),
    features: {
      captures: isPaidFeatureEnabled(env, "captures"),
      queues: isPaidFeatureEnabled(env, "queues"),
      replay: isPaidFeatureEnabled(env, "replay"),
      cron: isPaidFeatureEnabled(env, "cron"),
      retention: isPaidFeatureEnabled(env, "retention"),
      dualWrite: isPaidFeatureEnabled(env, "dualWrite"),
      cutover: isPaidFeatureEnabled(env, "cutover"),
    },
    bindings: {
      captureDb: Boolean(env.WORKER_CAPTURE_DB),
      retryQueue: Boolean(env.WEBHOOK_RETRY_QUEUE),
      deadLetterQueue: Boolean(env.WEBHOOK_DEAD_LETTER_QUEUE),
      retryStateDb: Boolean(env.WORKER_CAPTURE_DB),
    },
    captureRetentionDays: getCaptureRetentionDays(env),
    queueMaxAttempts: getWebhookRetryMaxAttempts(env),
  };
}

/**
 * Cron handler body: aggregates capture metadata, optionally prunes expired
 * rows, and reports health. All D1 access is gated by flags; errors are
 * converted to a non-throwing unhealthy result for logging/alerting.
 */
export async function runScheduledReconciliation(
  env: Env,
  controller: Pick<ScheduledController, "scheduledTime" | "cron"> = {
    scheduledTime: Date.now(),
    cron: "prep",
  },
  now: number = Date.now()
): Promise<ScheduledReconciliationResult> {
  const base: ScheduledReconciliationResult = {
    ran: false,
    scheduledTime: controller.scheduledTime,
    now,
    cron: controller.cron,
  };

  if (!isPaidFeatureEnabled(env, "cron")) {
    return { ...base, reason: "disabled" };
  }
  const db = env.WORKER_CAPTURE_DB;
  if (!db) return { ...base, reason: "d1_not_configured" };

  try {
    const totalResult = await db
      .prepare("SELECT COUNT(*) AS count FROM worker_captures")
      .all<CountRow>();
    const totalCaptures = asCount(totalResult.results?.[0]?.count);

    const expiredResult = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM worker_captures WHERE expires_at <= ?"
      )
      .bind(now)
      .all<CountRow>();
    const expiredCaptures = asCount(expiredResult.results?.[0]?.count);

    const kindResult = await db
      .prepare(
        "SELECT kind, COUNT(*) AS count FROM worker_captures GROUP BY kind"
      )
      .all<CountRow>();
    let retryCaptures = 0;
    let deadLetterCaptures = 0;
    let reconciliationCaptures = 0;
    for (const row of kindResult.results ?? []) {
      const kind = asString(row.kind);
      const count = asCount(row.count);
      if (kind === "queue_retry") retryCaptures += count;
      else if (kind === "dead_letter") deadLetterCaptures += count;
      else if (kind === "reconciliation") reconciliationCaptures += count;
    }

    let deletedExpired = 0;
    let reason: ScheduledReconciliationResult["reason"];
    if (isPaidFeatureEnabled(env, "retention")) {
      const deleteResult = await db
        .prepare("DELETE FROM worker_captures WHERE expires_at <= ?")
        .bind(now)
        .run();
      const changes = deleteResult.meta?.changes;
      deletedExpired =
        typeof changes === "number" && changes >= 0 ? changes : 0;
    } else if (expiredCaptures > 0) {
      reason = "retention_disabled";
    }

    // Bound D1 queue-claim storage when retries are enabled. Each Cron run
    // deletes at most MAX_QUEUE_CLAIM_CLEANUP_PER_RUN expired claim rows.
    let deletedExpiredClaims = 0;
    if (isPaidFeatureEnabled(env, "queues")) {
      const claimDelete = await db
        .prepare(
          `DELETE FROM worker_queue_claims
           WHERE claim_key IN (
             SELECT claim_key FROM worker_queue_claims
             WHERE lease_expires_at <= ? LIMIT ?
           )`
        )
        .bind(now, MAX_QUEUE_CLAIM_CLEANUP_PER_RUN)
        .run();
      const claimChanges = claimDelete.meta?.changes;
      deletedExpiredClaims =
        typeof claimChanges === "number" && claimChanges >= 0
          ? claimChanges
          : 0;
    }

    return {
      ...base,
      ran: true,
      ...(reason ? { reason } : {}),
      totalCaptures,
      expiredCaptures,
      deletedExpired,
      retryCaptures,
      deadLetterCaptures,
      reconciliationCaptures,
      deletedExpiredClaims,
      healthy: deadLetterCaptures === 0,
    };
  } catch {
    return { ...base, ran: false, reason: "d1_error", healthy: false };
  }
}
