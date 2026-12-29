import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type ActionCtx,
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
  SUPPORT_INBOX_DAY_MS,
  SUPPORT_INBOX_DIGEST_MAX_GROUPS,
  SUPPORT_INBOX_DIGEST_MAX_ROWS,
  SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES,
  SUPPORT_INBOX_DIGEST_WINDOW_MS,
  SUPPORT_INBOX_DISCORD_WEBHOOK_ENV,
  SUPPORT_INBOX_MAX_FILTER_HASHES,
  SUPPORT_INBOX_METADATA_RETENTION_MS,
  SUPPORT_INBOX_MUSE_CLAIM_LEASE_MS,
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
  type SupportInboxPriority,
  type SupportInboxSignalCode,
  type SupportInboxShadowGate,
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

export type SupportInboxShadowStateView = {
  _id: Id<"supportInboxShadowState">;
  key: string;
  shadowStartedAt: number;
  lastReceivedAt: number;
  lastEmailIdHash: string;
  lastDigestWindowEnd: number | null;
  newestSeenId: string | null;
  pollCursor: string | null;
  createdAt: number;
  updatedAt: number;
};

export type EnsureSupportInboxShadowStateResult = {
  created: boolean;
  shadowStartedAt: number;
  lastReceivedAt: number;
  lastEmailIdHash: string;
  newestSeenId: string | null;
  pollCursor: string | null;
};

export const getSupportInboxShadowState = internalQuery({
  args: {},
  handler: async (ctx): Promise<SupportInboxShadowStateView | null> => {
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
      lastDigestWindowEnd: row.lastDigestWindowEnd ?? null,
      newestSeenId: row.newestSeenId ?? null,
      pollCursor: row.pollCursor ?? null,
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
  handler: async (ctx): Promise<EnsureSupportInboxShadowStateResult> => {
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
        newestSeenId: existing.newestSeenId ?? null,
        pollCursor: existing.pollCursor ?? null,
      };
    }
    const now = Date.now();
    await ctx.db.insert("supportInboxShadowState", {
      key: SUPPORT_INBOX_STATE_KEY,
      shadowStartedAt: now,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
      lastDigestWindowEnd: 0,
      createdAt: now,
      updatedAt: now,
    });
    return {
      created: true,
      shadowStartedAt: now,
      lastReceivedAt: 0,
      lastEmailIdHash: "",
      newestSeenId: null,
      pollCursor: null,
    };
  },
});

const SUPPORT_INBOX_RESEND_ID_PATTERN = /^[A-Za-z0-9._~:-]{1,200}$/;

function normalizeSupportInboxPollCursor(value: string | null): string | null {
  if (value === null) return null;
  if (!SUPPORT_INBOX_RESEND_ID_PATTERN.test(value)) {
    throw new Error("Invalid support inbox poll cursor");
  }
  return value;
}

export type SetSupportInboxPollStateResult = {
  updated: boolean;
  newestSeenId: string | null;
  pollCursor: string | null;
};

/**
 * Persist only opaque Resend pagination ids used to resume a bounded scan.
 * No clock/body-derived timestamps or metadata are accepted here.
 */
export const setSupportInboxPollState = internalMutation({
  args: {
    newestSeenId: v.union(v.string(), v.null()),
    pollCursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args): Promise<SetSupportInboxPollStateResult> => {
    const newestSeenId =
      args.newestSeenId === null
        ? null
        : normalizeSupportInboxPollCursor(args.newestSeenId);
    const pollCursor =
      args.pollCursor === null
        ? null
        : normalizeSupportInboxPollCursor(args.pollCursor);
    const state = await ctx.db
      .query("supportInboxShadowState")
      .withIndex("by_key", (q) => q.eq("key", SUPPORT_INBOX_STATE_KEY))
      .first();
    if (!state) throw new Error("support inbox shadow state unavailable");
    await ctx.db.patch(state._id, {
      newestSeenId: newestSeenId ?? undefined,
      pollCursor: pollCursor ?? undefined,
      updatedAt: Date.now(),
    });
    return { updated: true, newestSeenId, pollCursor };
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

export type IngestSupportInboxMessagesResult = {
  inserted: number;
  duplicates: number;
  lastReceivedAt: number;
  lastEmailIdHash: string;
  shadowStartedAt: number;
  purgedExpired: number;
};

export const filterUnseenSupportInboxEmailIdHashes = internalQuery({
  args: {
    emailIdHashes: v.array(v.string()),
  },
  handler: async (ctx, args): Promise<{ unseen: string[] }> => {
    const uniqueHashes = Array.from(new Set(args.emailIdHashes));
    if (uniqueHashes.length > SUPPORT_INBOX_MAX_FILTER_HASHES) {
      throw new Error("Too many support inbox email hashes in one request");
    }
    const unseen: string[] = [];
    for (const emailIdHash of uniqueHashes) {
      if (!isSupportInboxSha256Hex(emailIdHash)) {
        throw new Error("Invalid support inbox email hash");
      }
      const existing = await ctx.db
        .query("supportInboxMessages")
        .withIndex("by_emailIdHash", (q) => q.eq("emailIdHash", emailIdHash))
        .first();
      if (existing) continue;
      const ignored = await ctx.db
        .query("supportInboxIgnoredEmails")
        .withIndex("by_emailIdHash", (q) => q.eq("emailIdHash", emailIdHash))
        .first();
      if (!ignored) unseen.push(emailIdHash);
    }
    return { unseen };
  },
});

export type RecordSupportInboxIgnoredEmailsResult = {
  inserted: number;
  duplicates: number;
};

export const recordSupportInboxIgnoredEmails = internalMutation({
  args: {
    emailIdHashes: v.array(v.string()),
  },
  handler: async (
    ctx,
    args
  ): Promise<RecordSupportInboxIgnoredEmailsResult> => {
    const uniqueHashes = Array.from(new Set(args.emailIdHashes));
    if (uniqueHashes.length > SUPPORT_INBOX_MAX_FILTER_HASHES) {
      throw new Error("Too many support inbox hashes in one request");
    }
    const now = Date.now();
    let inserted = 0;
    let duplicates = 0;
    for (const emailIdHash of uniqueHashes) {
      if (!isSupportInboxSha256Hex(emailIdHash)) {
        throw new Error("Invalid support inbox email hash");
      }
      const existingIgnored = await ctx.db
        .query("supportInboxIgnoredEmails")
        .withIndex("by_emailIdHash", (q) => q.eq("emailIdHash", emailIdHash))
        .first();
      const existingSupport = await ctx.db
        .query("supportInboxMessages")
        .withIndex("by_emailIdHash", (q) => q.eq("emailIdHash", emailIdHash))
        .first();
      if (existingIgnored || existingSupport) {
        duplicates += 1;
        continue;
      }
      await ctx.db.insert("supportInboxIgnoredEmails", {
        emailIdHash,
        firstSeenAt: now,
        retainUntil: now + SUPPORT_INBOX_METADATA_RETENTION_MS,
        createdAt: now,
      });
      inserted += 1;
    }
    return { inserted, duplicates };
  },
});

export const ingestSupportInboxMessages = internalMutation({
  args: {
    messages: v.array(supportInboxIngestMessageValidator),
  },
  handler: async (
    ctx,
    args
  ): Promise<IngestSupportInboxMessagesResult> => {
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
        lastDigestWindowEnd: 0,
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

export type SupportInboxDigestMessageRow = {
  groupKey: string;
  sender: string;
  subject: string;
  priority: SupportInboxPriority;
  urgent: boolean;
  signalCode: SupportInboxSignalCode;
  receivedAt: number;
};

export type SupportInboxDigestMessagePage = {
  rows: SupportInboxDigestMessageRow[];
  isDone: boolean;
  continueCursor: string;
};

export const listSupportInboxMessagesForDigestPage = internalQuery({
  args: {
    since: v.number(),
    until: v.number(),
    pageSize: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (
    ctx,
    args
  ): Promise<SupportInboxDigestMessagePage> => {
    const pageSize = Math.min(
      SUPPORT_INBOX_DIGEST_MAX_ROWS,
      Math.max(1, Math.trunc(args.pageSize))
    );
    const result = await ctx.db
      .query("supportInboxMessages")
      .withIndex("by_firstSeenAt", (q) =>
        q.gt("firstSeenAt", args.since).lte("firstSeenAt", args.until)
      )
      .order("desc")
      .paginate({ numItems: pageSize, cursor: args.cursor });
    return {
      rows: result.page.map((row) => ({
        groupKey: row.groupKey,
        sender: row.sender,
        subject: row.subject,
        priority: row.priority,
        urgent: row.urgent,
        signalCode: isSupportInboxSignalCode(row.signalCode)
          ? row.signalCode
          : ("general" as const),
        receivedAt: row.receivedAt,
      })),
      isDone: result.isDone,
      continueCursor: result.continueCursor,
    };
  },
});

export type SupportInboxDigestWindowScan = {
  rows: SupportInboxDigestMessageRow[];
  pagesScanned: number;
  maxScanPages: number;
  complete: boolean;
};

async function collectSupportInboxMessagesForDigestWindow(
  ctx: ActionCtx,
  input: { since: number; until: number }
): Promise<SupportInboxDigestWindowScan> {
  const rows: SupportInboxDigestMessageRow[] = [];
  let cursor: string | null = null;
  let pagesScanned = 0;
  let complete = false;
  for (
    let page = 0;
    page < SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES;
    page += 1
  ) {
    const result: SupportInboxDigestMessagePage = await ctx.runQuery(
      internal.supportInboxShadow.listSupportInboxMessagesForDigestPage,
      {
        since: input.since,
        until: input.until,
        pageSize: SUPPORT_INBOX_DIGEST_MAX_ROWS,
        cursor,
      }
    );
    pagesScanned += 1;
    rows.push(...result.rows);
    if (result.isDone) {
      complete = true;
      break;
    }
    if (!result.continueCursor || result.continueCursor === cursor) break;
    cursor = result.continueCursor;
  }
  return {
    rows,
    pagesScanned,
    maxScanPages: SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES,
    complete,
  };
}

export type PurgeExpiredSupportInboxMessagesResult = {
  deleted: number;
  deletedMessages: number;
  deletedIgnored: number;
  deletedAlerts: number;
  deletedRuns: number;
};

export const purgeExpiredSupportInboxMessages = internalMutation({
  args: {},
  handler: async (ctx): Promise<PurgeExpiredSupportInboxMessagesResult> => {
    const now = Date.now();
    const retentionCutoff = now - SUPPORT_INBOX_METADATA_RETENTION_MS;
    const expired = await ctx.db
      .query("supportInboxMessages")
      .withIndex("by_retainUntil", (q) => q.lt("retainUntil", now))
      .take(SUPPORT_INBOX_PURGE_BATCH_SIZE);
    for (const row of expired) {
      await ctx.db.delete(row._id);
    }
    const expiredIgnored = await ctx.db
      .query("supportInboxIgnoredEmails")
      .withIndex("by_retainUntil", (q) => q.lt("retainUntil", now))
      .take(SUPPORT_INBOX_PURGE_BATCH_SIZE);
    for (const row of expiredIgnored) {
      await ctx.db.delete(row._id);
    }
    const expiredAlerts = await ctx.db
      .query("opsAlerts")
      .withIndex("by_event_createdAt", (q) =>
        q.eq("event", SUPPORT_INBOX_URGENT_EVENT).lt("createdAt", retentionCutoff)
      )
      .take(SUPPORT_INBOX_PURGE_BATCH_SIZE);
    for (const row of expiredAlerts) {
      await ctx.db.delete(row._id);
    }
    const expiredRuns = await ctx.db
      .query("supportInboxAlertRuns")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", retentionCutoff))
      .take(SUPPORT_INBOX_PURGE_BATCH_SIZE);
    for (const row of expiredRuns) {
      await ctx.db.delete(row._id);
    }
    return {
      deleted:
        expired.length +
        expiredIgnored.length +
        expiredAlerts.length +
        expiredRuns.length,
      deletedMessages: expired.length,
      deletedIgnored: expiredIgnored.length,
      deletedAlerts: expiredAlerts.length,
      deletedRuns: expiredRuns.length,
    };
  },
});

const DELIVERY_CLAIM_MS = 60 * 1000;

export type RecentSupportInboxUrgentAlertRow = {
  entityId: string;
  dedupeKey: string;
  delivered: boolean;
  deliveryClaimedAt: number | null;
  createdAt: number;
  resolved: boolean;
};

export const getRecentSupportInboxUrgentAlerts = internalQuery({
  args: {
    since: v.number(),
    until: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<RecentSupportInboxUrgentAlertRow[]> => {
    const rows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_event_createdAt", (q) =>
        q
          .eq("event", SUPPORT_INBOX_URGENT_EVENT)
          .gte("createdAt", args.since)
          .lte("createdAt", args.until)
      )
      .order("desc")
      .take(500);
    return rows.map((row) => ({
      entityId: row.entityId ?? "",
      dedupeKey: row.dedupeKey,
      delivered: row.delivered,
      deliveryClaimedAt: row.deliveryClaimedAt ?? null,
      createdAt: row.createdAt,
      resolved: row.resolvedAt !== undefined,
    }));
  },
});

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

export type ClaimSupportInboxMuseDigestRunResult = {
  claimed: boolean;
  deduped: boolean;
  inFlight: boolean;
  previousStatus: "claimed" | "delivered" | "undelivered" | null;
  runId: Id<"supportInboxAlertRuns">;
};

export const claimSupportInboxMuseDigestRun = internalMutation({
  args: { now: v.number(), day: v.string() },
  handler: async (
    ctx,
    args
  ): Promise<ClaimSupportInboxMuseDigestRunResult> => {
    const now =
      Number.isFinite(args.now) && args.now > 0 ? args.now : Date.now();
    const key = `${SUPPORT_INBOX_MUSE_RUN_KEY_PREFIX}${args.day}`;
    const existing = await ctx.db
      .query("supportInboxAlertRuns")
      .withIndex("by_key", (q) => q.eq("key", key))
      .first();
    if (existing) {
      if (existing.status === "delivered") {
        return {
          claimed: false,
          deduped: true,
          inFlight: false,
          previousStatus: "delivered",
          runId: existing._id,
        };
      }
      if (existing.status === "claimed") {
        const lastUpdatedAt = existing.updatedAt ?? existing.createdAt;
        if (now - lastUpdatedAt < SUPPORT_INBOX_MUSE_CLAIM_LEASE_MS) {
          return {
            claimed: false,
            deduped: false,
            inFlight: true,
            previousStatus: "claimed",
            runId: existing._id,
          };
        }
      }
      await ctx.db.patch(existing._id, {
        status: "claimed",
        attempts: existing.attempts + 1,
        updatedAt: now,
        deliveryError: undefined,
      });
      return {
        claimed: true,
        deduped: false,
        inFlight: false,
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
      inFlight: false,
      previousStatus: null,
      runId,
    };
  },
});

export type MarkSupportInboxMuseDigestRunResult = {
  updated: boolean;
  lastDigestWindowEnd: number | null;
};

export const markSupportInboxMuseDigestRun = internalMutation({
  args: {
    runId: v.id("supportInboxAlertRuns"),
    delivered: v.boolean(),
    now: v.number(),
    error: v.optional(v.string()),
    windowEnd: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args
  ): Promise<MarkSupportInboxMuseDigestRunResult> => {
    const row = await ctx.db.get(args.runId);
    if (!row) return { updated: false, lastDigestWindowEnd: null };
    const now =
      Number.isFinite(args.now) && args.now > 0 ? args.now : Date.now();
    await ctx.db.patch(args.runId, {
      status: args.delivered ? "delivered" : "undelivered",
      updatedAt: now,
      deliveredAt: args.delivered ? now : undefined,
      deliveryError: args.delivered
        ? undefined
        : (args.error ?? "unknown").slice(0, 500),
    });
    let lastDigestWindowEnd: number | null = null;
    if (
      args.delivered &&
      typeof args.windowEnd === "number" &&
      Number.isFinite(args.windowEnd) &&
      args.windowEnd > 0
    ) {
      const state = await ctx.db
        .query("supportInboxShadowState")
        .withIndex("by_key", (q) => q.eq("key", SUPPORT_INBOX_STATE_KEY))
        .first();
      if (state) {
        lastDigestWindowEnd = Math.max(
          state.lastDigestWindowEnd ?? 0,
          args.windowEnd
        );
        await ctx.db.patch(state._id, {
          lastDigestWindowEnd,
          updatedAt: now,
        });
      }
    }
    return { updated: true, lastDigestWindowEnd };
  },
});

export type SupportInboxMuseSummary = {
  allowed: boolean;
  reason: string;
  attempted: boolean;
  delivered: boolean;
  deduped: boolean;
  inFlight: boolean;
  retried: boolean;
  undelivered: boolean;
  deliveryError?: string;
};

export type SupportInboxUrgentSummary = {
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
  windowIncomplete: boolean;
};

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
  windowComplete: boolean;
  pagesScanned: number;
  maxScanPages: number;
  urgentWindowComplete: boolean;
  urgentPagesScanned: number;
  grouping: SupportInboxGrouping;
  preview: {
    digest: string | null;
    firstUrgent: string | null;
  };
  muse: SupportInboxMuseSummary;
  urgent: SupportInboxUrgentSummary;
};

export type SupportInboxUrgentAlertsRunSummary = {
  skipped: boolean;
  reason?: string;
  now: number;
  shadowStartedAt: number | null;
  shadowComplete: boolean;
  urgentEnabled: boolean;
  urgentAllowed: boolean;
  urgentReason: string;
  purgedExpired: number;
  windowComplete: boolean;
  pagesScanned: number;
  maxScanPages: number;
  urgent: SupportInboxUrgentSummary;
};

function emptyGrouping(): SupportInboxGrouping {
  return { totalMessages: 0, totalGroups: 0, groups: [], omittedGroups: 0 };
}

function emptyUrgentSummary(reason: string): SupportInboxUrgentSummary {
  return {
    allowed: false,
    reason,
    eligible: 0,
    heldDuringShadow: 0,
    attempted: 0,
    sent: 0,
    failed: 0,
    deduped: 0,
    capped: 0,
    noWebhook: 0,
    disabled: 0,
    windowIncomplete: false,
  };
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

async function deliverSupportInboxUrgentGroups(
  ctx: ActionCtx,
  input: {
    now: number;
    shadowStartedAt: number;
    gate: SupportInboxShadowGate;
    env: Record<string, string | undefined>;
    deployment: { environment: string; host: string };
    urgentGroups: SupportInboxDigestGroup[];
  }
): Promise<SupportInboxUrgentSummary> {
  const summary: SupportInboxUrgentSummary = {
    allowed: input.gate.urgentAllowed,
    reason: input.gate.urgentReason,
    eligible: input.urgentGroups.length,
    heldDuringShadow: 0,
    attempted: 0,
    sent: 0,
    failed: 0,
    deduped: 0,
    capped: 0,
    noWebhook: 0,
    disabled: 0,
    windowIncomplete: false,
  };
  if (!input.gate.shadowComplete) {
    if (input.gate.urgentFlagEnabled) {
      summary.heldDuringShadow = input.urgentGroups.length;
    } else {
      summary.disabled = input.urgentGroups.length;
    }
    return summary;
  }
  if (!input.gate.urgentAllowed) {
    summary.disabled = input.urgentGroups.length;
    return summary;
  }
  const webhook = resolveSupportInboxWebhookUrl(
    input.env,
    SUPPORT_INBOX_DISCORD_WEBHOOK_ENV
  );
  if (!webhook) {
    summary.noWebhook = input.urgentGroups.length;
    return summary;
  }
  const recentAlerts = await ctx.runQuery(
    internal.supportInboxShadow.getRecentSupportInboxUrgentAlerts,
    {
      since: input.now - SUPPORT_INBOX_URGENT_COOLDOWN_MS,
      until: input.now,
    }
  );
  const recentByEntity = new Map<string, RecentSupportInboxUrgentAlertRow>();
  for (const row of recentAlerts) {
    if (
      row.createdAt > input.now - SUPPORT_INBOX_URGENT_COOLDOWN_MS &&
      row.entityId.length > 0 &&
      !recentByEntity.has(row.entityId)
    ) {
      recentByEntity.set(row.entityId, row);
    }
  }
  const retryGroups: SupportInboxDigestGroup[] = [];
  const newGroups: SupportInboxDigestGroup[] = [];
  for (const group of input.urgentGroups) {
    const recent = recentByEntity.get(group.groupKey);
    if (recent && !recent.resolved) {
      if (recent.delivered) {
        summary.deduped += 1;
        continue;
      }
      if (
        typeof recent.deliveryClaimedAt === "number" &&
        input.now - recent.deliveryClaimedAt < DELIVERY_CLAIM_MS
      ) {
        summary.deduped += 1;
        continue;
      }
      retryGroups.push(group);
      continue;
    }
    newGroups.push(group);
  }
  // Retry already-recorded failed alerts before new alerts so an hourly cap
  // cannot strand a retry behind a newer message.
  const pendingGroups = [...retryGroups, ...newGroups];
  for (let index = 0; index < pendingGroups.length; index += 1) {
    // Per-run allowance counts only pending attempts (delivered/cooldown/
    // in-flight groups were filtered before this loop), so later groups drain
    // on subsequent polls without starvation.
    if (summary.attempted >= SUPPORT_INBOX_URGENT_MAX_PER_RUN) break;
    const group = pendingGroups[index];
    const dedupeKey = `${SUPPORT_INBOX_URGENT_DEDUPE_PREFIX}${group.groupKey}`;
    const message = buildSupportInboxUrgentAlertMessage({
      group,
      signalCode: group.signalCode,
      now: input.now,
      deployment: input.deployment,
    });
    const context = sanitizeSupportInboxText(
      JSON.stringify({
        groupKey: group.groupKey,
        priority: group.priority,
        count: group.count,
        signalCode: group.signalCode,
        environment: input.deployment.environment,
        host: input.deployment.host,
        shadowStartedAt: input.shadowStartedAt,
      }),
      4000
    );
    const reservation = await ctx.runMutation(
      internal.supportInboxShadow.reserveSupportInboxUrgentAlert,
      {
        now: input.now,
        dedupeKey,
        message,
        entityId: group.groupKey,
        context,
        dedupeWindowMs: SUPPORT_INBOX_URGENT_COOLDOWN_MS,
      }
    );
    if (reservation.capped) {
      summary.capped += pendingGroups.length - index;
      break;
    }
    if (!reservation.recorded || !reservation.alertId) {
      summary.deduped += 1;
      continue;
    }
    summary.attempted += 1;
    const delivery = await deliverUrgentAlertWebhook({
      webhook,
      content: message,
    });
    await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
      id: reservation.alertId,
      delivered: delivery.ok,
      error: delivery.error,
    });
    if (delivery.ok) summary.sent += 1;
    else summary.failed += 1;
  }
  return summary;
}

export const runSupportInboxUrgentAlerts = internalAction({
  args: {},
  handler: async (ctx): Promise<SupportInboxUrgentAlertsRunSummary> => {
    const now = Date.now();
    const env = process.env;
    const urgentEnabled =
      env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG] === "true";
    // Run bounded retention cleanup even while delivery flags are off, so
    // shadow-mode polling (and quiet periods) still clear expired metadata,
    // ignored-email hashes, alert copies, and day-run rows.
    const purgeResult = await ctx.runMutation(
      internal.supportInboxShadow.purgeExpiredSupportInboxMessages,
      {}
    );
    if (!urgentEnabled) {
      return {
        skipped: true,
        reason: "disabled",
        now,
        shadowStartedAt: null,
        shadowComplete: false,
        urgentEnabled: false,
        urgentAllowed: false,
        urgentReason: "urgent_disabled",
        purgedExpired: purgeResult.deleted,
        windowComplete: true,
        pagesScanned: 0,
        maxScanPages: SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES,
        urgent: emptyUrgentSummary("urgent_disabled"),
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
    const window = await collectSupportInboxMessagesForDigestWindow(ctx, {
      since: now - SUPPORT_INBOX_DAY_MS,
      until: now,
    });
    const grouping = groupSupportInboxMessages(
      window.rows,
      Math.max(1, window.rows.length)
    );
    const urgentGroups = grouping.groups.filter((group) => group.urgent);
    if (!window.complete) {
      return {
        skipped: true,
        reason: "window_incomplete",
        now,
        shadowStartedAt,
        shadowComplete: gate.shadowComplete,
        urgentEnabled: true,
        urgentAllowed: false,
        urgentReason: "window_incomplete",
        purgedExpired: purgeResult.deleted,
        windowComplete: false,
        pagesScanned: window.pagesScanned,
        maxScanPages: window.maxScanPages,
        urgent: {
          ...emptyUrgentSummary("window_incomplete"),
          eligible: urgentGroups.length,
          windowIncomplete: true,
        },
      };
    }
    const deployment = convexDeploymentTag();
    const urgent = await deliverSupportInboxUrgentGroups(ctx, {
      now,
      shadowStartedAt,
      gate,
      env,
      deployment,
      urgentGroups,
    });
    return {
      skipped: false,
      now,
      shadowStartedAt,
      shadowComplete: gate.shadowComplete,
      urgentEnabled: true,
      urgentAllowed: gate.urgentAllowed,
      urgentReason: gate.urgentReason,
      purgedExpired: purgeResult.deleted,
      windowComplete: true,
      pagesScanned: window.pagesScanned,
      maxScanPages: window.maxScanPages,
      urgent,
    };
  },
});

export const runSupportInboxDigest = internalAction({
  args: {},
  handler: async (ctx): Promise<SupportInboxDigestRunSummary> => {
    const now = Date.now();
    const env = process.env;
    const day = utcDayForSupportInbox(now);
    const windowEnd = now;
    const urgentFlagEnabled =
      env[SUPPORT_INBOX_URGENT_DISCORD_ENABLED_FLAG] === "true";
    const museFlagEnabled =
      env[SUPPORT_INBOX_MUSE_DIGEST_ENABLED_FLAG] === "true";
    // Retention cleanup is independent of delivery enablement so shadow-mode
    // digest runs also apply the 90-day metadata retention bound.
    const purgeResult = await ctx.runMutation(
      internal.supportInboxShadow.purgeExpiredSupportInboxMessages,
      {}
    );

    const disabledMuse: SupportInboxMuseSummary = {
      allowed: false,
      reason: "muse_disabled",
      attempted: false,
      delivered: false,
      deduped: false,
      inFlight: false,
      retried: false,
      undelivered: false,
    };
    const disabledUrgent = emptyUrgentSummary("urgent_disabled");

    if (!urgentFlagEnabled && !museFlagEnabled) {
      return {
        skipped: true,
        reason: "disabled",
        now,
        day,
        windowStart: now - SUPPORT_INBOX_DIGEST_WINDOW_MS,
        windowEnd,
        purgedExpired: purgeResult.deleted,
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
        windowComplete: true,
        pagesScanned: 0,
        maxScanPages: SUPPORT_INBOX_DIGEST_MAX_SCAN_PAGES,
        urgentWindowComplete: true,
        urgentPagesScanned: 0,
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
    const lastDigestWindowEnd = existingState?.lastDigestWindowEnd ?? 0;
    const windowStart =
      lastDigestWindowEnd > 0 && lastDigestWindowEnd < now
        ? lastDigestWindowEnd
        : now - SUPPORT_INBOX_DIGEST_WINDOW_MS;

    const gate = evaluateSupportInboxShadowGate({
      now,
      shadowStartedAt,
      env,
    });
    const digestWindow = await collectSupportInboxMessagesForDigestWindow(
      ctx,
      { since: windowStart, until: windowEnd }
    );
    const grouping = groupSupportInboxMessages(
      digestWindow.rows,
      SUPPORT_INBOX_DIGEST_MAX_GROUPS
    );
    const urgentWindow = await collectSupportInboxMessagesForDigestWindow(
      ctx,
      { since: now - SUPPORT_INBOX_DAY_MS, until: now }
    );
    const urgentGrouping = groupSupportInboxMessages(
      urgentWindow.rows,
      Math.max(1, urgentWindow.rows.length)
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
      windowComplete: digestWindow.complete,
      deployment,
    });
    const urgentGroups = urgentGrouping.groups.filter((group) => group.urgent);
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
      windowComplete: digestWindow.complete,
      pagesScanned: digestWindow.pagesScanned,
      maxScanPages: digestWindow.maxScanPages,
      urgentWindowComplete: urgentWindow.complete,
      urgentPagesScanned: urgentWindow.pagesScanned,
      grouping,
      preview: { digest: digestContent, firstUrgent: firstUrgentPreview },
      muse: {
        allowed: gate.museAllowed,
        reason: gate.museReason,
        attempted: false,
        delivered: false,
        deduped: false,
        inFlight: false,
        retried: false,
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
        windowIncomplete: !urgentWindow.complete,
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
      if (!digestWindow.complete) {
        summary.muse.reason = "digest_window_incomplete";
        summary.muse.undelivered = true;
        summary.muse.deliveryError = "digest_window_incomplete";
      } else if (!destination) {
        summary.muse.reason = "destination_not_configured";
        summary.muse.undelivered = true;
        summary.muse.deliveryError = "destination_not_configured";
      } else {
        const claim = await ctx.runMutation(
          internal.supportInboxShadow.claimSupportInboxMuseDigestRun,
          { now, day }
        );
        if (!claim.claimed) {
          summary.muse.reason = claim.inFlight
            ? "delivery_in_flight"
            : "day_already_claimed";
          summary.muse.deduped = claim.deduped;
          summary.muse.inFlight = claim.inFlight;
        } else {
          summary.muse.attempted = true;
          summary.muse.retried =
            claim.previousStatus === "undelivered" ||
            claim.previousStatus === "claimed";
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
              windowEnd,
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

    if (!urgentWindow.complete) {
      summary.urgent = {
        ...summary.urgent,
        allowed: false,
        reason: "window_incomplete",
        disabled: urgentGroups.length,
        windowIncomplete: true,
      };
    } else {
      summary.urgent = await deliverSupportInboxUrgentGroups(ctx, {
        now,
        shadowStartedAt,
        gate,
        env,
        deployment,
        urgentGroups,
      });
    }

    return summary;
  },
});
