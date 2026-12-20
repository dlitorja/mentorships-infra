import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { convexDeploymentTag } from "./opsAlerts";
import {
  buildSupportInboxDigestMessage,
  buildSupportInboxUrgentAlertMessage,
  groupSupportInboxMessages,
  type SupportInboxDigestGroup,
  type SupportInboxGrouping,
} from "./lib/supportInboxDigest";
import {
  SUPPORT_INBOX_DIGEST_MAX_GROUPS,
  SUPPORT_INBOX_DIGEST_MAX_ROWS,
  SUPPORT_INBOX_DIGEST_WINDOW_MS,
  SUPPORT_INBOX_DISCORD_WEBHOOK_ENV,
  SUPPORT_INBOX_METADATA_RETENTION_MS,
  SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG,
  SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV,
  SUPPORT_INBOX_MUSE_RUN_KEY_PREFIX,
  SUPPORT_INBOX_PURGE_BATCH_SIZE,
  SUPPORT_INBOX_URGENT_COOLDOWN_MS,
  SUPPORT_INBOX_URGENT_DEDUPE_PREFIX,
  SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG,
  SUPPORT_INBOX_URGENT_EVENT,
  SUPPORT_INBOX_URGENT_MAX_PER_DAY,
  SUPPORT_INBOX_URGENT_MAX_PER_HOUR,
  SUPPORT_INBOX_URGENT_MAX_PER_RUN,
  buildSupportInboxDiscordPayload,
  buildSupportInboxMuseDigestPayload,
  evaluateSupportInboxShadowGate,
  isSupportInboxPriority,
  isSupportInboxSha256Hex,
  isSupportInboxSignalCode,
  resolveSupportInboxWebhookUrl,
  sanitizeSupportInboxSender,
  sanitizeSupportInboxSubject,
  sanitizeSupportInboxText,
  startOfUtcDayForSupportInbox,
  utcDayForSupportInbox,
  type SupportInboxSignalCode,
} from "./lib/supportInboxPolicy";

/**
 * Tech Queue #55 — support-inbox alerting shadow state, ingest idempotency,
 * and gated daily digest/urgent delivery.
 *
 * Default-off/fail-closed:
 *   - No delivery flag -> action returns disabled before state/network.
 *   - `shadowStartedAt` is persisted server-side on first enabled run and is
 *     never accepted from HTTP bodies / caller-provided clocks.
 *   - During the first 7 full days (7x24h) there are no urgent Discord fetches
 *     and no daily Muse digest fetches; only a sanitized preview is returned.
 *   - Only after >=7 full days AND each exact-true activation flag may urgent
 *     Discord (existing `ALERT_WEBHOOK_URL` + `opsAlerts` pattern) and daily
 *     Muse digest (placeholder default-off webhook seam) be attempted.
 *   - Missing webhook/destination returns undelivered/no fetch.
 *   - No bodies are persisted here; only sanitized sender/subject metadata and
 *     hashed IDs/group keys.
 */

export const SUPPORT_INBOX_STATE_KEY = "default";

export const getSupportInboxShadowState = internalQuery({
  args: {},
  handler: async (ctx) => {
    const row = await ctx.db
      .query("supportInboxShadowState")
      .withIndex("by_key", (q) => q.eq("key", SUPPORT_INBOX_STATE_KEY))
      .first();
    if (!row) return null;
    return {
      _id: row._id,
      key: row.key,
      shadowStartedAt: row.shadowStartedAt,
      lastReceivedAt: row.lastReceivedAt,
      lastEmailIdHash: row.lastEmailIdHash,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  },
});

/**
 * Creates the singleton shadow state once. Deliberately takes no clock/body
 * arguments so callers cannot backdate `shadowStartedAt`.
 */
export const ensureSupportInboxShadowState = internalMutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("supportInboxShadowState")
      .withIndex("by_key", (q) => q.eq("key", SUPPORT_INBOX_STATE_KEY))
      .first();
    if (existing) {
      return {
        created: false,
        shadowStartedAt: existing.shadowStartedAt,
        lastReceivedAt: existing.lastReceivedAt,
        lastEmailIdHash: existing.lastEmailIdHash,
      };
    }
    const now = Date.now();
    await ctx.db.insert("supportInboxShadowState", {
      key: SUPPORT_INBOX_STATE_KEY,
      shadowStartedAt: now,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
      createdAt: now,
      updatedAt: now,
    });
    return {
      created: true,
      shadowStartedAt: now,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
    };
  },
});

const supportInboxIngestMessageValidator = v.object({
  emailIdHash: v.string(),
  groupKey: v.string(),
  sender: v.string(),
  subject: v.string(),
  receivedAt: v.number(),
  priority: v.union(
    v.literal("P1"),
    v.literal("P2"),
    v.literal("P3"),
    v.literal("P4")
  ),
  urgent: v.boolean(),
  quarantined: v.boolean(),
  signalCode: v.string(),
});

export const ingestSupportInboxMessages = internalMutation({
  args: {
    messages: v.array(supportInboxIngestMessageValidator),
  },
  handler: async (ctx, args) => {
    if (args.messages.length > 100) {
      throw new Error("Too many support inbox messages in one request");
    }
    let state = await ctx.db
      .query("supportInboxShadowState")
      .withIndex("by_key", (q) => q.eq("key", SUPPORT_INBOX_STATE_KEY))
      .first();
    const now = Date.now();
    if (!state) {
      const id = await ctx.db.insert("supportInboxShadowState", {
        key: SUPPORT_INBOX_STATE_KEY,
        shadowStartedAt: now,
        lastReceivedAt: 0,
        lastEmailIdHash: "",
        createdAt: now,
        updatedAt: now,
      });
      state = await ctx.db.get(id);
    }
    if (!state) throw new Error("support inbox shadow state unavailable");

    let inserted = 0;
    let duplicates = 0;
    let lastReceivedAt = state.lastReceivedAt;
    let lastEmailIdHash = state.lastEmailIdHash;

    for (const message of args.messages) {
      if (
        !isSupportInboxSha256Hex(message.emailIdHash) ||
        !isSupportInboxSha256Hex(message.groupKey)
      ) {
        throw new Error("Invalid support inbox hashed identifier");
      }
      if (!isSupportInboxPriority(message.priority)) {
        throw new Error("Invalid support inbox priority");
      }
      if (
        typeof message.receivedAt !== "number" ||
        !Number.isFinite(message.receivedAt) ||
        message.receivedAt <= 0
      ) {
        throw new Error("Invalid support inbox receivedAt");
      }
      const existing = await ctx.db
        .query("supportInboxMessages")
        .withIndex("by_emailIdHash", (q) =>
          q.eq("emailIdHash", message.emailIdHash)
        )
        .first();
      if (existing) {
        duplicates += 1;
        continue;
      }
      const signalCode: SupportInboxSignalCode = isSupportInboxSignalCode(
        message.signalCode
      )
        ? message.signalCode
        : "general";
      await ctx.db.insert("supportInboxMessages", {
        emailIdHash: message.emailIdHash,
        groupKey: message.groupKey,
        sender: sanitizeSupportInboxSender(message.sender),
        subject: sanitizeSupportInboxSubject(message.subject),
        receivedAt: message.receivedAt,
        firstSeenAt: now,
        priority: message.priority,
        urgent: message.urgent,
        quarantined: message.quarantined,
        signalCode,
        retainUntil: now + SUPPORT_INBOX_METADATA_RETENTION_MS,
        createdAt: now,
      });
      inserted += 1;
      if (
        message.receivedAt > lastReceivedAt ||
        (message.receivedAt === lastReceivedAt &&
          message.emailIdHash > lastEmailIdHash)
      ) {
        lastReceivedAt = message.receivedAt;
        lastEmailIdHash = message.emailIdHash;
      }
    }

    await ctx.db.patch(state._id, {
      lastReceivedAt,
      lastEmailIdHash,
      updatedAt: now,
    });

    const expired = await ctx.db
      .query("supportInboxMessages")
      .withIndex("by_retainUntil", (q) => q.lt("retainUntil", now))
      .take(20);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }

    return {
      inserted,
      duplicates,
      lastReceivedAt,
      lastEmailIdHash,
      shadowStartedAt: state.shadowStartedAt,
      purgedExpired: expired.length,
    };
  },
});

export const listSupportInboxMessagesForDigest = internalQuery({
  args: {
    since: v.number(),
    until: v.number(),
    limit: v.number(),
  },
  handler: async (ctx, args) => {
    const limit = Math.min(
      SUPPORT_INBOX_DIGEST_MAX_ROWS,
      Math.max(1, Math.trunc(args.limit))
    );
    const rows = await ctx.db
      .query("supportInboxMessages")
      .withIndex("by_receivedAt", (q) =>
        q.gte("receivedAt", args.since).lte("receivedAt", args.until)
      )
      .order("desc")
      .take(limit);
    return rows.map((row) => ({
      groupKey: row.groupKey,
      sender: row.sender,
      subject: row.subject,
      priority: row.priority,
      urgent: row.urgent,
      signalCode: isSupportInboxSignalCode(row.signalCode)
        ? row.signalCode
        : ("general" as const),
      receivedAt: row.receivedAt,
    }));
  },
});

export const purgeExpiredSupportInboxMessages = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("supportInboxMessages")
      .withIndex("by_retainUntil", (q) => q.lt("retainUntil", now))
      .take(SUPPORT_INBOX_PURGE_BATCH_SIZE);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }
    return { deleted: expired.length };
  },
});

const DELIVERY_CLAIM_MS = 60 * 1000;

export type ReserveSupportInboxUrgentAlertResponse = {
  recorded: boolean;
  deduped: boolean;
  inFlight: boolean;
  capped: boolean;
  alertId?: Id<"opsAlerts">;
};

export const reserveSupportInboxUrgentAlert = internalMutation({
  args: {
    now: v.number(),
    dedupeKey: v.string(),
    message: v.string(),
    entityId: v.string(),
    context: v.string(),
    dedupeWindowMs: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<ReserveSupportInboxUrgentAlertResponse> => {
    const now =
      Number.isFinite(args.now) && args.now > 0 ? args.now : Date.now();
    const dedupeKey = args.dedupeKey.slice(0, 240);
    const cooldownCutoff = now - Math.max(60_000, args.dedupeWindowMs);
    const recent = await ctx.db
      .query("opsAlerts")
      .withIndex("by_dedupeKey", (q) => q.eq("dedupeKey", dedupeKey))
      .order("desc")
      .take(20);
    const existing = recent.find(
      (row) => row.resolvedAt === undefined && row.createdAt > cooldownCutoff
    );
    if (existing) {
      if (existing.delivered) {
        return {
          recorded: false,
          deduped: true,
          inFlight: false,
          capped: false,
          alertId: existing._id,
        };
      }
      const claimIsFresh =
        typeof existing.deliveryClaimedAt === "number" &&
        now - existing.deliveryClaimedAt < DELIVERY_CLAIM_MS;
      if (claimIsFresh) {
        return {
          recorded: false,
          deduped: false,
          inFlight: true,
          capped: false,
          alertId: existing._id,
        };
      }
      await ctx.db.patch(existing._id, { deliveryClaimedAt: now });
      return {
        recorded: true,
        deduped: false,
        inFlight: false,
        capped: false,
        alertId: existing._id,
      };
    }

    const hourCutoff = now - 60 * 60 * 1000;
    const dayCutoff = startOfUtcDayForSupportInbox(now);
    const hourRows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_event_createdAt", (q) =>
        q.eq("event", SUPPORT_INBOX_URGENT_EVENT).gte("createdAt", hourCutoff)
      )
      .take(SUPPORT_INBOX_URGENT_MAX_PER_HOUR + 1);
    if (hourRows.length >= SUPPORT_INBOX_URGENT_MAX_PER_HOUR) {
      return {
        recorded: false,
        deduped: false,
        inFlight: false,
        capped: true,
      };
    }
    const dayRows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_event_createdAt", (q) =>
        q.eq("event", SUPPORT_INBOX_URGENT_EVENT).gte("createdAt", dayCutoff)
      )
      .take(SUPPORT_INBOX_URGENT_MAX_PER_DAY + 1);
    if (dayRows.length >= SUPPORT_INBOX_URGENT_MAX_PER_DAY) {
      return {
        recorded: false,
        deduped: false,
        inFlight: false,
        capped: true,
      };
    }

    const alertId = await ctx.db.insert("opsAlerts", {
      severity: "critical",
      event: SUPPORT_INBOX_URGENT_EVENT,
      dedupeKey,
      message: args.message.slice(0, 1000),
      source: "convex:support-inbox-shadow",
      entityId: args.entityId.slice(0, 240),
      context: args.context.slice(0, 4000),
      delivered: false,
      deliveryClaimedAt: now,
      createdAt: now,
    });
    return {
      recorded: true,
      deduped: false,
      inFlight: false,
      capped: false,
      alertId,
    };
  },
});

export const claimSupportInboxMuseDigestRun = internalMutation({
  args: { now: v.number(), day: v.string() },
  handler: async (ctx, args) => {
    const now =
      Number.isFinite(args.now) && args.now > 0 ? args.now : Date.now();
    const key = `${SUPPORT_INBOX_MUSE_RUN_KEY_PREFIX}${args.day}`;
    const existing = await ctx.db
      .query("supportInboxAlertRuns")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (existing) {
      return {
        claimed: false,
        deduped: true,
        previousStatus: existing.status,
        runId: existing._id,
      };
    }
    const runId = await ctx.db.insert("supportInboxAlertRuns", {
      key,
      kind: "muse_digest",
      status: "claimed",
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    });
    return {
      claimed: true,
      deduped: false,
      previousStatus: null,
      runId,
    };
  },
});

export const markSupportInboxMuseDigestRun = internalMutation({
  args: {
    runId: v.id("supportInboxAlertRuns"),
    delivered: v.boolean(),
    now: v.number(),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.runId);
    if (!row) return { updated: false };
    await ctx.db.patch(args.runId, {
      status: args.delivered ? "delivered" : "undelivered",
      updatedAt: args.now,
      deliveredAt: args.delivered ? args.now : undefined,
      deliveryError: args.delivered
        ? undefined
        : (args.error ?? "unknown").slice(0, 500),
    });
    return { updated: true };
  },
});

export type SupportInboxDigestRunSummary = {
  skipped: boolean;
  reason?: string;
  now: number;
  day: string;
  windowStart: number;
  windowEnd: number;
  purgedExpired: number;
  shadowStartedAt: number | null;
  shadowComplete: boolean;
  shadowAgeMs: number | null;
  shadowAgeDays: number | null;
  urgentFlagEnabled: boolean;
  museFlagEnabled: boolean;
  urgentAllowed: boolean;
  urgentReason: string;
  museAllowed: boolean;
  museReason: string;
  grouping: SupportInboxGrouping;
  preview: {
    digest: string | null;
    firstUrgent: string | null;
  };
  muse: {
    allowed: boolean;
    reason: string;
    attempted: boolean;
    delivered: boolean;
    deduped: boolean;
    undelivered: boolean;
    deliveryError?: string;
  };
  urgent: {
    allowed: boolean;
    reason: string;
    eligible: number;
    heldDuringShadow: number;
    attempted: number;
    sent: number;
    failed: number;
    deduped: number;
    capped: number;
    noWebhook: number;
    disabled: number;
  };
};

function emptyGrouping(): SupportInboxGrouping {
  return { totalMessages: 0, totalGroups: 0, groups: [], omittedGroups: 0 };
}

async function deliverUrgentAlertWebhook(input: {
  webhook: string;
  content: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await fetch(input.webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildSupportInboxDiscordPayload(input.content)),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return { ok: true };
    return { ok: false, error: `http_${response.status}` };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : "network_error";
    return { ok: false, error: reason };
  }
}

async function deliverMuseDigestWebhook(input: {
  destination: string;
  content: string;
}): Promise<{ ok: boolean; error?: string }> {
  try {
    const response = await fetch(input.destination, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildSupportInboxMuseDigestPayload(input.content)),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) return { ok: true };
    return { ok: false, error: `http_${response.status}` };
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : "network_error";
    return { ok: false, error: reason };
  }
}

export const runSupportInboxDigest = internalAction({
  args: {},
  handler: async (ctx): Promise<SupportInboxDigestRunSummary> => {
    const now = Date.now();
    const env = process.env;
    const day = utcDayForSupportInbox(now);
    const windowStart = now - SUPPORT_INBOX_DIGEST_WINDOW_MS;
    const windowEnd = now;
    const urgentFlagEnabled =
      env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG] === "true";
    const museFlagEnabled =
      env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG] === "true";

    const disabledMuse = {
      allowed: false,
      reason: "muse_disabled",
      attempted: false,
      delivered: false,
      deduped: false,
      undelivered: false,
    };
    const disabledUrgent = {
      allowed: false,
      reason: "urgent_disabled",
      eligible: 0,
      heldDuringShadow: 0,
      attempted: 0,
      sent: 0,
      failed: 0,
      deduped: 0,
      capped: 0,
      noWebhook: 0,
      disabled: 0,
    };

    if (!urgentFlagEnabled && !museFlagEnabled) {
      return {
        skipped: true,
        reason: "disabled",
        now,
        day,
        windowStart,
        windowEnd,
        purgedExpired: 0,
        shadowStartedAt: null,
        shadowComplete: false,
        shadowAgeMs: null,
        shadowAgeDays: null,
        urgentFlagEnabled,
        museFlagEnabled,
        urgentAllowed: false,
        urgentReason: "urgent_disabled",
        museAllowed: false,
        museReason: "muse_disabled",
        grouping: emptyGrouping(),
        preview: { digest: null, firstUrgent: null },
        muse: disabledMuse,
        urgent: disabledUrgent,
      };
    }

    const existingState = await ctx.runQuery(
      internal.supportInboxShadow.getSupportInboxShadowState,
      {}
    );
    let shadowStartedAt = existingState?.shadowStartedAt ?? null;
    if (shadowStartedAt === null) {
      const ensured = await ctx.runMutation(
        internal.supportInboxShadow.ensureSupportInboxShadowState,
        {}
      );
      shadowStartedAt = ensured.shadowStartedAt;
    }

    const gate = evaluateSupportInboxShadowGate({
      now,
      shadowStartedAt,
      env,
    });
    const purgeResult = await ctx.runMutation(
      internal.supportInboxShadow.purgeExpiredSupportInboxMessages,
      {}
    );
    const rows = await ctx.runQuery(
      internal.supportInboxShadow.listSupportInboxMessagesForDigest,
      {
        since: windowStart,
        until: windowEnd,
        limit: SUPPORT_INBOX_DIGEST_MAX_ROWS,
      }
    );
    const grouping = groupSupportInboxMessages(
      rows,
      SUPPORT_INBOX_DIGEST_MAX_GROUPS
    );
    const deployment = convexDeploymentTag();
    const digestContent = buildSupportInboxDigestMessage({
      day,
      windowStart,
      windowEnd,
      grouping,
      shadowStartedAt,
      shadowComplete: gate.shadowComplete,
      urgentAllowed: gate.urgentAllowed,
      museAllowed: gate.museAllowed,
      deployment,
    });
    const urgentGroups = grouping.groups
      .filter((group) => group.urgent)
      .slice(0, SUPPORT_INBOX_URGENT_MAX_PER_RUN);
    const firstUrgentGroup: SupportInboxDigestGroup | null =
      urgentGroups[0] ?? null;
    const firstUrgentPreview = firstUrgentGroup
      ? buildSupportInboxUrgentAlertMessage({
          group: firstUrgentGroup,
          signalCode: firstUrgentGroup.signalCode,
          now,
          deployment,
        })
      : null;

    const summary: SupportInboxDigestRunSummary = {
      skipped: false,
      now,
      day,
      windowStart,
      windowEnd,
      purgedExpired: purgeResult.deleted,
      shadowStartedAt,
      shadowComplete: gate.shadowComplete,
      shadowAgeMs: gate.shadowAgeMs,
      shadowAgeDays: gate.shadowAgeDays,
      urgentFlagEnabled,
      museFlagEnabled,
      urgentAllowed: gate.urgentAllowed,
      urgentReason: gate.urgentReason,
      museAllowed: gate.museAllowed,
      museReason: gate.museReason,
      grouping,
      preview: { digest: digestContent, firstUrgent: firstUrgentPreview },
      muse: {
        allowed: gate.museAllowed,
        reason: gate.museReason,
        attempted: false,
        delivered: false,
        deduped: false,
        undelivered: false,
      },
      urgent: {
        allowed: gate.urgentAllowed,
        reason: gate.urgentReason,
        eligible: urgentGroups.length,
        heldDuringShadow: 0,
        attempted: 0,
        sent: 0,
        failed: 0,
        deduped: 0,
        capped: 0,
        noWebhook: 0,
        disabled: 0,
      },
    };

    if (!gate.shadowComplete) {
      if (gate.urgentFlagEnabled) {
        summary.urgent.heldDuringShadow = urgentGroups.length;
      } else {
        summary.urgent.disabled = urgentGroups.length;
      }
      return summary;
    }

    // Daily Muse digest delivery (gated by exact-true flag + shadow + destination).
    if (gate.museAllowed) {
      const destination = resolveSupportInboxWebhookUrl(
        env,
        SUPPORT_INBOX_MUSE_DIGEST_WEBHOOK_ENV
      );
      if (!destination) {
        summary.muse.reason = "destination_not_configured";
        summary.muse.undelivered = true;
        summary.muse.deliveryError = "destination_not_configured";
      } else {
        const claim = await ctx.runMutation(
          internal.supportInboxShadow.claimSupportInboxMuseDigestRun,
          { now, day }
        );
        if (!claim.claimed || !claim.runId) {
          summary.muse.reason = "day_already_claimed";
          summary.muse.deduped = true;
        } else {
          summary.muse.attempted = true;
          const delivery = await deliverMuseDigestWebhook({
            destination,
            content: digestContent,
          });
          await ctx.runMutation(
            internal.supportInboxShadow.markSupportInboxMuseDigestRun,
            {
              runId: claim.runId,
              delivered: delivery.ok,
              now,
              error: delivery.error,
            }
          );
          summary.muse.delivered = delivery.ok;
          if (!delivery.ok) {
            summary.muse.undelivered = true;
            summary.muse.deliveryError = delivery.error;
            summary.muse.reason = "delivery_failed";
          } else {
            summary.muse.reason = "allowed";
          }
        }
      }
    }

    // Urgent Discord alerts (gated by exact-true flag + shadow + webhook).
    if (!gate.urgentAllowed) {
      summary.urgent.disabled = urgentGroups.length;
    } else {
      const webhook = resolveSupportInboxWebhookUrl(
        env,
        SUPPORT_INBOX_DISCORD_WEBHOOK_ENV
      );
      if (!webhook) {
        summary.urgent.noWebhook = urgentGroups.length;
      } else {
        for (const group of urgentGroups) {
          const dedupeKey = `${SUPPORT_INBOX_URGENT_DEDUPE_PREFIX}${group.groupKey}`;
          const message = buildSupportInboxUrgentAlertMessage({
            group,
            signalCode: group.signalCode,
            now,
            deployment,
          });
          const context = sanitizeSupportInboxText(
            JSON.stringify({
              groupKey: group.groupKey,
              priority: group.priority,
              count: group.count,
              signalCode: group.signalCode,
              environment: deployment.environment,
              host: deployment.host,
              shadowStartedAt,
            }),
            4000
          );
          const reservation = await ctx.runMutation(
            internal.supportInboxShadow.reserveSupportInboxUrgentAlert,
            {
              now,
              dedupeKey,
              message,
              entityId: group.groupKey,
              context,
              dedupeWindowMs: SUPPORT_INBOX_URGENT_COOLDOWN_MS,
            }
          );
          if (reservation.capped) {
            summary.urgent.capped += 1;
            continue;
          }
          if (!reservation.recorded || !reservation.alertId) {
            summary.urgent.deduped += 1;
            continue;
          }
          summary.urgent.attempted += 1;
          const delivery = await deliverUrgentAlertWebhook({
            webhook,
            content: message,
          });
          await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
            id: reservation.alertId,
            delivered: delivery.ok,
            error: delivery.error,
          });
          if (delivery.ok) summary.urgent.sent += 1;
          else summary.urgent.failed += 1;
        }
      }
    }

    return summary;
  },
});


