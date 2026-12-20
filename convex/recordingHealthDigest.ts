import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { convexDeploymentTag } from "./opsAlerts";
import {
  buildRecordingHealthDigestMessage,
  buildRecordingHealthHardFailureMessage,
  failureSignatureForRecordingHealth,
  RECORDING_HEALTH_DIGEST_MAX_CHARS,
} from "./lib/recordingHealthDigest";
import {
  RECORDING_HEALTH_ALERT_MAX_PER_DAY,
  RECORDING_HEALTH_ALERT_MAX_PER_HOUR,
  RECORDING_HEALTH_DAY_MS,
  RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG,
  RECORDING_HEALTH_DIGEST_ENABLED_FLAG,
  RECORDING_HEALTH_DIGEST_WINDOW_MS,
  RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS,
  evaluateRecordingHealthDiscordHardFailureGate,
  isRecordingHealthShadowComplete,
  resolveRecordingHealthWebhookUrl,
  sanitizeRecordingHealthCheckId,
  sanitizeRecordingHealthText,
  startOfUtcDayForRecordingHealth,
  utcDayForRecordingHealth,
} from "./lib/recordingHealthPolicy";

/**
 * Tech Queue #52 ops-only digest + Discord hard-failure gating.
 *
 * Approved rollout:
 *   - Warnings are digest-only and never paged to Discord.
 *   - During the first 7 full days (digest-only shadow), hard failures are
 *     included in the ops-only digest but NEVER sent as Discord hard-failure
 *     alerts.
 *   - Only after 7 full days from the persisted server-side shadow start, and
 *     with both rollout env flags exact "true", may hard failures be delivered
 *     to the existing ops Discord webhook (`ALERT_WEBHOOK_URL`).
 *   - No Resend/email path for #52; existing env-gated Resend sender stays
 *     off/inert.
 *   - Reuses the existing ops alert pattern: `opsAlerts` row recorded before
 *     delivery, dedupe key/window, mention-free Discord payload
 *     `allowed_mentions.parse: []`, no webhook URL persisted in errors.
 *   - No hide/remove/student/instructor notification path exists.
 */

const MAX_ALERT_TAKE = 1000;

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export const countRecordingHealthOpsAlerts = internalQuery({
  args: {
    event: v.string(),
    since: v.number(),
    until: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<number> => {
    if (!Number.isFinite(args.since)) return 0;
    const rows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_createdAt", (q) => q.gte("createdAt", args.since))
      .take(MAX_ALERT_TAKE);
    return rows.filter(
      (row) =>
        row.event === args.event &&
        (args.until === undefined || row.createdAt <= args.until)
    ).length;
  },
});

type DigestRunSummary = {
  skipped: boolean;
  reason?: string;
  now: number;
  day: string;
  windowStart: number;
  windowEnd: number;
  shadowStartedAt: number | null;
  shadowComplete: boolean;
  shadowAgeMs: number | null;
  counts: { total: number; pass: number; warn: number; fail: number };
  digestEnabled: boolean;
  hardFailureGate: {
    allowed: boolean;
    reason: string;
    hardFailuresFlagEnabled: boolean;
  };
  digest: {
    recorded: boolean;
    deduped: boolean;
    attempted: boolean;
    delivered: boolean;
    skippedReason?: string;
    deliveryError?: string;
  };
  hardFailures: {
    eligible: number;
    attempted: number;
    sent: number;
    failed: number;
    deduped: number;
    capped: number;
    heldDuringShadow: number;
    disabled: number;
    noWebhook: number;
  };
};

export const runRecordingHealthDigest = internalAction({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<DigestRunSummary> => {
    const now = finitePositive(args.now) ? args.now : Date.now();
    const env = process.env;
    const digestEnabled =
      env[RECORDING_HEALTH_DIGEST_ENABLED_FLAG] === "true";
    const hardFailuresFlagEnabled =
      env[RECORDING_HEALTH_DISCORD_HARD_FAILURES_ENABLED_FLAG] === "true";

    const existingState = await ctx.runQuery(
      internal.recordingHealth.getRecordingHealthRolloutState,
      {}
    );
    let shadowStartedAt: number | null = existingState?.shadowStartedAt ?? null;
    if (digestEnabled && shadowStartedAt === null) {
      const ensured = await ctx.runMutation(
        internal.recordingHealth.ensureRecordingHealthRolloutState,
        args.now === undefined ? {} : { now: args.now }
      );
      shadowStartedAt = ensured.shadowStartedAt;
    }

    const day = utcDayForRecordingHealth(now);
    const windowStart = now - RECORDING_HEALTH_DIGEST_WINDOW_MS;
    const windowEnd = now;
    const results = await ctx.runQuery(
      internal.recordingHealth.listRecordingHealthResultsForDigest,
      { since: windowStart, until: windowEnd, limit: 500 }
    );
    const counts = { total: results.length, pass: 0, warn: 0, fail: 0 };
    for (const result of results) {
      counts[result.status] += 1;
    }

    const shadowComplete =
      shadowStartedAt !== null &&
      isRecordingHealthShadowComplete(now, shadowStartedAt);
    const shadowAgeMs =
      shadowStartedAt !== null ? now - shadowStartedAt : null;
    const gate = evaluateRecordingHealthDiscordHardFailureGate({
      now,
      shadowStartedAt,
      env,
    });
    const webhook = resolveRecordingHealthWebhookUrl(env);
    const deployment = convexDeploymentTag();

    const summary: DigestRunSummary = {
      skipped: false,
      now,
      day,
      windowStart,
      windowEnd,
      shadowStartedAt,
      shadowComplete,
      shadowAgeMs,
      counts,
      digestEnabled,
      hardFailureGate: {
        allowed: gate.allowed,
        reason: gate.reason,
        hardFailuresFlagEnabled,
      },
      digest: {
        recorded: false,
        deduped: false,
        attempted: false,
        delivered: false,
      },
      hardFailures: {
        eligible: counts.fail,
        attempted: 0,
        sent: 0,
        failed: 0,
        deduped: 0,
        capped: 0,
        heldDuringShadow: 0,
        disabled: 0,
        noWebhook: 0,
      },
    };

    // Default-off/fail-closed: with both rollout flags off nothing is recorded
    // or sent and no state row is created.
    if (!digestEnabled && !hardFailuresFlagEnabled) {
      summary.skipped = true;
      summary.reason = "disabled";
      summary.digest.skippedReason = "digest_disabled";
      summary.hardFailures.disabled = counts.fail;
      return summary;
    }

    if (digestEnabled) {
      const digestContent = buildRecordingHealthDigestMessage({
        day,
        windowStart,
        windowEnd,
        results,
        shadowStartedAt: shadowStartedAt ?? now,
        shadowComplete,
        discordHardFailuresAllowed: gate.allowed,
        deployment,
      });

      const digestRecorded = await ctx.runMutation(
        internal.opsAlerts.recordOpsAlert,
        {
          severity: "info",
          event: "recording_health.digest",
          dedupeKey: `recording-health:digest:${day}`,
          message: sanitizeRecordingHealthText(
            `Recording health digest ${day}: ${counts.total} checked, ${counts.fail} fail, ${counts.warn} warn (${counts.pass} pass); ops-only`,
            1000
          ),
          source: "convex:recording-health-digest",
          context: sanitizeRecordingHealthText(
            JSON.stringify({
              day,
              total: counts.total,
              pass: counts.pass,
              warn: counts.warn,
              fail: counts.fail,
              shadowStartedAt,
              shadowComplete,
              discordHardFailuresAllowed: gate.allowed,
              environment: deployment.environment,
              host: deployment.host,
            }),
            4000
          ),
          dedupeWindowMs: RECORDING_HEALTH_DAY_MS,
        }
      );

      if (!digestRecorded.recorded) {
        summary.digest.recorded = false;
        summary.digest.deduped = true;
      } else {
        summary.digest.recorded = true;
        if (!digestRecorded.alertId) {
          summary.digest.skippedReason = "alert_id_missing";
        } else if (!webhook) {
          await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
            id: digestRecorded.alertId,
            delivered: false,
            error: "ALERT_WEBHOOK_URL not configured",
          });
          summary.digest.skippedReason = "webhook_not_configured";
          summary.digest.deliveryError = "ALERT_WEBHOOK_URL not configured";
        } else {
          summary.digest.attempted = true;
          try {
            const response = await fetch(webhook, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                content: digestContent.slice(
                  0,
                  RECORDING_HEALTH_DIGEST_MAX_CHARS
                ),
                allowed_mentions: { parse: [] },
              }),
              signal: AbortSignal.timeout(5000),
            });
            const deliveryError = response.ok
              ? undefined
              : `http_${response.status}`;
            await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
              id: digestRecorded.alertId,
              delivered: response.ok,
              error: deliveryError,
            });
            summary.digest.delivered = response.ok;
            summary.digest.deliveryError = deliveryError;
          } catch (error) {
            const reason =
              error instanceof Error && error.name === "TimeoutError"
                ? "timeout"
                : "network_error";
            await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
              id: digestRecorded.alertId,
              delivered: false,
              error: reason,
            });
            summary.digest.delivered = false;
            summary.digest.deliveryError = reason;
          }
        }
      }
    } else {
      summary.digest.skippedReason = "digest_disabled";
    }

    const failureResults = results.filter(
      (result) => result.status === "fail"
    );
    if (failureResults.length > 0) {
      if (!shadowComplete) {
        // Held during the digest-only shadow (even if the hard-failure flag is
        // set early); no ops alert row and no Discord fetch for hard failures.
        summary.hardFailures.heldDuringShadow = failureResults.length;
      } else if (!gate.allowed) {
        summary.hardFailures.disabled = failureResults.length;
      } else if (!webhook) {
        summary.hardFailures.noWebhook = failureResults.length;
      } else {
        let hourCount = await ctx.runQuery(
          internal.recordingHealthDigest.countRecordingHealthOpsAlerts,
          {
            event: "recording_health.hard_failure",
            since: now - 60 * 60 * 1000,
          }
        );
        let dayCount = await ctx.runQuery(
          internal.recordingHealthDigest.countRecordingHealthOpsAlerts,
          {
            event: "recording_health.hard_failure",
            since: startOfUtcDayForRecordingHealth(now),
          }
        );

        for (const result of failureResults) {
          if (
            hourCount >= RECORDING_HEALTH_ALERT_MAX_PER_HOUR ||
            dayCount >= RECORDING_HEALTH_ALERT_MAX_PER_DAY
          ) {
            summary.hardFailures.capped += 1;
            continue;
          }
          const signature = failureSignatureForRecordingHealth(result);
          const dedupeKey = `recording-health:hard-failure:${result.recordingKeyHash}:${signature}`;
          const failedChecks = result.checks
            .filter((check) => check.outcome === "fail")
            .map((check) => ({
              id: sanitizeRecordingHealthCheckId(check.id),
              reason: sanitizeRecordingHealthText(check.reason, 160),
            }));
          const recorded = await ctx.runMutation(
            internal.opsAlerts.recordOpsAlert,
            {
              severity: "critical",
              event: "recording_health.hard_failure",
              dedupeKey,
              message: sanitizeRecordingHealthText(
                `Recording health hard failure: ${result.recordingKeyHash} (${signature})`,
                1000
              ),
              source: "convex:recording-health-digest",
              entityId: result.sessionIdRef.slice(0, 240),
              context: sanitizeRecordingHealthText(
                JSON.stringify({
                  sessionRef: result.sessionIdRef,
                  recordingKeyHash: result.recordingKeyHash,
                  failedChecks,
                  failureSignature: signature,
                  checkedAt:
                    typeof result.checkedAt === "number"
                      ? result.checkedAt
                      : null,
                  environment: deployment.environment,
                  host: deployment.host,
                }),
                4000
              ),
              dedupeWindowMs: RECORDING_HEALTH_HARD_FAILURE_COOLDOWN_MS,
            }
          );

          if (!recorded.recorded || !recorded.alertId) {
            summary.hardFailures.deduped += 1;
            continue;
          }

          hourCount += 1;
          dayCount += 1;
          summary.hardFailures.attempted += 1;
          const content = buildRecordingHealthHardFailureMessage({
            result,
            deployment,
          });
          try {
            const response = await fetch(webhook, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                content: content.slice(0, RECORDING_HEALTH_DIGEST_MAX_CHARS),
                allowed_mentions: { parse: [] },
              }),
              signal: AbortSignal.timeout(5000),
            });
            const deliveryError = response.ok
              ? undefined
              : `http_${response.status}`;
            await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
              id: recorded.alertId,
              delivered: response.ok,
              error: deliveryError,
            });
            if (response.ok) summary.hardFailures.sent += 1;
            else summary.hardFailures.failed += 1;
          } catch (error) {
            const reason =
              error instanceof Error && error.name === "TimeoutError"
                ? "timeout"
                : "network_error";
            await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
              id: recorded.alertId,
              delivered: false,
              error: reason,
            });
            summary.hardFailures.failed += 1;
          }
        }
      }
    }

    return summary;
  },
});
