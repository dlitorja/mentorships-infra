import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { convexDeploymentTag } from "./opsAlerts";
import { v } from "convex/values";

/**
 * Tier 2 digest — the durability net behind Tier 1.
 *
 * `docs/axiom-alerts-v2.md` §4 defines Tier 2 as a single daily digest of
 * warning-class `opsAlerts`, not a page. Axiom cannot see the Convex table, so
 * the digest is collected here and delivered through the same
 * `ALERT_WEBHOOK_URL` path as every other ops alert.
 *
 * Decision (recorded in the doc): daily at 09:00 America/Chicago, owner Dee.
 * Convex crons run in UTC, so the schedule is hourly and the action gates on
 * the local hour. That keeps 09:00 local across the DST transition instead of
 * drifting an hour twice a year.
 *
 * Deliberately no Discord mentions: the repo has no established Discord user
 * id for the owner, and the alert channel has always been mention-free
 * (`allowed_mentions.parse: []`) so an automated digest cannot @everyone.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export const TIER2_DIGEST_HOUR = 9;
export const TIER2_DIGEST_TIME_ZONE = "America/Chicago";
export const TIER2_DIGEST_OWNER = "Dee";

/**
 * Tier 2 events named in `docs/axiom-alerts-v2.md` §4. They are listed so the
 * digest labels known signals consistently; any other unresolved warning in
 * the window is still included ("other non-Axiom opsAlerts items").
 */
export const TIER2_KNOWN_EVENTS = [
  "email.purchase_confirmation.failed",
  "email.refund.failed",
  "email.kajabi_inbox.auth",
  "email.access_review.config",
  "ratelimit.fail_open",
  "onboarding.unlinked_buyers",
] as const;

const MAX_DIGEST_ROWS = 5000;

export type Tier2DigestGroup = {
  event: string;
  count: number;
  oldestAt: number;
  newestAt: number;
  lastDelivered: boolean;
  lastDeliveryError: string | null;
};

export type Tier2DigestSummary = {
  tier2: Tier2DigestGroup[];
  totalWarnings: number;
  tier1Count: number;
  truncated: boolean;
  windowMs: number;
};

/** Wall clock in the digest's timezone, independent of the Convex host TZ. */
export function digestClock(now: number): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIER2_DIGEST_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date(now));

  const pick = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  // `hour12: false` can render midnight as "24" in some ICU versions.
  const hour = Number(pick("hour")) % 24;
  return {
    day: `${pick("year")}-${pick("month")}-${pick("day")}`,
    hour,
  };
}

/** Compact UTC stamp: `MM-DD HH:mmZ`. Deterministic regardless of host TZ. */
function formatStamp(ms: number): string {
  const date = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(date.getUTCMonth() + 1)}-${two(date.getUTCDate())} ${two(
    date.getUTCHours()
  )}:${two(date.getUTCMinutes())}Z`;
}

const MAX_CONTENT_CHARS = 1900;

/**
 * One row per event, newest state wins for delivery status. Sorted by volume
 * so the loudest signal is at the top of a truncated digest.
 */
export function buildTier2DigestMessage(input: {
  day: string;
  summary: Tier2DigestSummary;
  deployment: { environment: string; host: string };
}): string {
  const { summary } = input;
  const headerLines = [
    `📋 TIER 2 DIGEST · ${input.day} · ${TIER2_DIGEST_TIME_ZONE}`,
    "Last 24h ops alerts (unresolved)",
    summary.truncated
      ? `Tier 2 warnings: ${summary.totalWarnings} (lower bound — scan truncated)`
      : `Tier 2 warnings: ${summary.totalWarnings}`,
  ];
  const footerLines = [
    `Tier 1 counts for context: ${summary.tier1Count} (already paged immediately)`,
    `Owner: ${TIER2_DIGEST_OWNER}`,
    summary.truncated
      ? "Window truncated — unresolved warnings may be missing; open Admin → Ops alerts."
      : "Open Admin → Ops alerts for the full rows.",
    `env: ${input.deployment.environment} · ${input.deployment.host}`,
  ];

  const compose = (eventLines: string[], omitted: number) => {
    const lines = [...headerLines, ...eventLines];
    if (omitted > 0) {
      lines.push(
        `- +${omitted} more event(s) — open Admin → Ops alerts`
      );
    }
    lines.push(...footerLines);
    return lines.join("\n");
  };

  // Footer is reserved first: a long event list must never evict the owner,
  // the truncation warning, or the deployment tag. Add event lines only while
  // the composed message still fits.
  const eventLines: string[] = [];
  for (const group of summary.tier2) {
    const line = formatGroupLine(group);
    const candidate = [...eventLines, line];
    const omittedIfStop = summary.tier2.length - candidate.length;
    if (compose(candidate, omittedIfStop).length > MAX_CONTENT_CHARS) break;
    eventLines.push(line);
  }

  let content = compose(
    eventLines,
    summary.tier2.length - eventLines.length
  );
  // Only reachable if the header/footer alone exceed the cap.
  if (content.length > MAX_CONTENT_CHARS) {
    content = `${content.slice(0, MAX_CONTENT_CHARS - 1)}…`;
  }
  return content;
}

function formatGroupLine(group: Tier2DigestGroup): string {
  const delivery = group.lastDelivered
    ? "delivered"
    : `delivery failed${
        group.lastDeliveryError ? ` (${group.lastDeliveryError})` : ""
      }`;
  return `- ${group.event}: ${group.count}× · oldest ${formatStamp(
    group.oldestAt
  )} · newest ${formatStamp(group.newestAt)} · last ${delivery}`;
}

/**
 * Reads exactly the digest window through `by_createdAt`; resolved rows are
 * dropped because a recovered warning is not follow-up work. Critical rows
 * are counted for context only — they paged on their own.
 */
export const collectTier2Digest = internalQuery({
  args: {
    now: v.optional(v.number()),
    windowMs: v.optional(v.number()),
    maxRows: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Tier2DigestSummary> => {
    const now = args.now ?? Date.now();
    const windowMs = Math.max(60_000, args.windowMs ?? DAY_MS);
    const cutoff = now - windowMs;
    const maxRows = Math.max(1, args.maxRows ?? MAX_DIGEST_ROWS);

    // One extra row is the truncation probe; the bound protects the action
    // from an incident-scale backlog.
    const rows = await ctx.db
      .query("opsAlerts")
      .withIndex("by_createdAt", (q) => q.gte("createdAt", cutoff))
      .order("desc")
      .take(maxRows + 1);

    const truncated = rows.length > maxRows;
    const windowRows = truncated ? rows.slice(0, maxRows) : rows;

    const groups = new Map<string, Tier2DigestGroup>();
    let tier1Count = 0;

    for (const row of windowRows) {
      if (row.resolvedAt !== undefined) continue;
      if (row.severity === "critical") {
        tier1Count += 1;
        continue;
      }
      if (row.severity !== "warning") continue;

      const timestamp = row.createdAt ?? row._creationTime;
      const existing = groups.get(row.event);
      if (!existing) {
        groups.set(row.event, {
          event: row.event,
          count: 1,
          oldestAt: timestamp,
          newestAt: timestamp,
          lastDelivered: row.delivered,
          lastDeliveryError: row.deliveryError ?? null,
        });
        continue;
      }
      existing.count += 1;
      existing.oldestAt = Math.min(existing.oldestAt, timestamp);
      // Rows arrive newest-first, so the first row seen is the latest state.
      if (timestamp > existing.newestAt) {
        existing.newestAt = timestamp;
        existing.lastDelivered = row.delivered;
        existing.lastDeliveryError = row.deliveryError ?? null;
      }
    }

    const tier2 = [...groups.values()].sort(
      (a, b) => b.count - a.count || a.event.localeCompare(b.event)
    );

    return {
      tier2,
      totalWarnings: tier2.reduce((total, group) => total + group.count, 0),
      tier1Count,
      truncated,
      windowMs,
    };
  },
});

export type Tier2DigestResult = {
  skipped: boolean;
  reason?: "disabled" | "not_due" | "no_tier2";
  totalWarnings: number;
  tier1Count: number;
  delivered: boolean;
  deduped?: boolean;
};

/**
 * Hourly cron entry point; posts only during the 09:00 local hour. `force`
 * and `now` are test seams — the cron passes no args.
 */
export const runTier2Digest = internalAction({
  args: {
    now: v.optional(v.number()),
    force: v.optional(v.boolean()),
    /** Test seam for the scan bound; the cron passes no args. */
    maxRows: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Tier2DigestResult> => {
    if (process.env.TIER2_DIGEST_ENABLED === "false") {
      return {
        skipped: true,
        reason: "disabled",
        totalWarnings: 0,
        tier1Count: 0,
        delivered: false,
      };
    }

    const now = args.now ?? Date.now();
    const { day, hour } = digestClock(now);
    if (!args.force && hour !== TIER2_DIGEST_HOUR) {
      return {
        skipped: true,
        reason: "not_due",
        totalWarnings: 0,
        tier1Count: 0,
        delivered: false,
      };
    }

    const summary = await ctx.runQuery(
      internal.tier2Digest.collectTier2Digest,
      { now, maxRows: args.maxRows }
    );

    // A zero-signal day has nothing to digest; a daily "0 warnings" ping is
    // noise that trains operators to ignore the channel. A truncated scan is
    // different: zero *found* warnings may hide unresolved ones, so it must
    // still post the lower-bound notice.
    if (summary.totalWarnings === 0 && !summary.truncated) {
      return {
        skipped: true,
        reason: "no_tier2",
        totalWarnings: 0,
        tier1Count: summary.tier1Count,
        delivered: false,
      };
    }

    const webhook = process.env.ALERT_WEBHOOK_URL;
    const deployment = convexDeploymentTag();
    const recorded = await ctx.runMutation(internal.opsAlerts.recordOpsAlert, {
      severity: "info",
      event: "tier2.digest",
      // One digest per local day even if the hourly gate runs twice.
      dedupeKey: `tier2.digest:${day}`,
      message: `Tier 2 digest: ${summary.totalWarnings} unresolved warning(s) in the last 24h. Owner: ${TIER2_DIGEST_OWNER}.`,
      source: "convex:tier2-digest",
      dedupeWindowMs: DAY_MS,
      context: JSON.stringify({
        day,
        totalWarnings: summary.totalWarnings,
        tier1Count: summary.tier1Count,
        events: summary.tier2.map((group) => ({
          event: group.event,
          count: group.count,
        })),
        truncated: summary.truncated,
        environment: deployment.environment,
        host: deployment.host,
      }),
    });

    if (!recorded.recorded || !recorded.alertId) {
      return {
        skipped: false,
        totalWarnings: summary.totalWarnings,
        tier1Count: summary.tier1Count,
        delivered: false,
        deduped: true,
      };
    }

    if (!webhook) {
      await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
        id: recorded.alertId,
        delivered: false,
        error: "ALERT_WEBHOOK_URL not configured",
      });
      return {
        skipped: false,
        totalWarnings: summary.totalWarnings,
        tier1Count: summary.tier1Count,
        delivered: false,
      };
    }

    const content = buildTier2DigestMessage({ day, summary, deployment });

    try {
      const response = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content,
          // Never ping from the digest; no owner user id is established.
          allowed_mentions: { parse: [] },
        }),
        signal: AbortSignal.timeout(5000),
      });
      const delivered = response.ok;
      await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
        id: recorded.alertId,
        delivered,
        error: delivered ? undefined : `http_${response.status}`,
      });
      return {
        skipped: false,
        totalWarnings: summary.totalWarnings,
        tier1Count: summary.tier1Count,
        delivered,
      };
    } catch (error) {
      await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
        id: recorded.alertId,
        delivered: false,
        // Never store the webhook URL; it is a credential.
        error:
          error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "network_error",
      });
      return {
        skipped: false,
        totalWarnings: summary.totalWarnings,
        tier1Count: summary.tier1Count,
        delivered: false,
      };
    }
  },
});
