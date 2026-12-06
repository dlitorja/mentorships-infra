import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { convexDeploymentTag } from "./opsAlerts";
import { v } from "convex/values";

const DAY_MS = 24 * 60 * 60 * 1000;

type DigestResult = {
  skipped: boolean;
  totalEmails: number;
  delivered: boolean;
  /** True when the page bound stopped the scan before the range ended. */
  truncated: boolean;
};

type DigestSummary = {
  cutoff: number;
  truncated: boolean;
  nextCursor: string | null;
  totalEmails: number;
  totalPacks: number;
  totalSeats: number;
  oldestAt: number;
};

/** Page bound for the digest loop: 20 scans x 2,000 rows per table. */
const MAX_DIGEST_PAGES = 20;

/**
 * Nightly digest (Convex cron, gated by `UNLINKED_BUYERS_DIGEST_ENABLED`).
 *
 * The plan called for an Inngest job; this repo is moving scheduled work to
 * Convex to cut Inngest executions, and the collector is already here. The
 * Admin panel is the primary surface — the digest only says "N buyers have
 * unclaimed packs, open Admin".
 */
export const runUnlinkedBuyerDigest = internalAction({
  // `scanLimit` is a test seam; the cron passes no args.
  args: { scanLimit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<DigestResult> => {
    if (process.env.UNLINKED_BUYERS_DIGEST_ENABLED !== "true") {
      return { skipped: true, totalEmails: 0, delivered: false, truncated: false };
    }

    // Follow the scan cursor until the range is exhausted (or a page bound is
    // hit). A capped window can contain only excluded rows and produce zero
    // groups; stopping at the first page would report "no unlinked buyers"
    // while eligible ones sit further along the range.
    const summary: DigestSummary = {
      cutoff: Date.now(),
      truncated: false,
      nextCursor: null,
      totalEmails: 0,
      totalPacks: 0,
      totalSeats: 0,
      oldestAt: Number.POSITIVE_INFINITY,
    };
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: DigestSummary = await ctx.runQuery(
        internal.unlinkedBuyers.collectUnlinkedBuyersForDigest,
        {
          limit: 2000,
          afterEmail: cursor ?? undefined,
          scanLimit: args.scanLimit,
        }
      );
      summary.totalEmails += page.totalEmails;
      summary.totalPacks += page.totalPacks;
      summary.totalSeats += page.totalSeats;
      summary.oldestAt = Math.min(summary.oldestAt, page.oldestAt);
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < MAX_DIGEST_PAGES);
    // `truncated` means the *count* may be incomplete. Following the cursor to
    // the end completes every window; only stopping at the page bound leaves
    // anything unread. Per-page window truncation is not an incomplete count.
    summary.truncated = cursor !== null;

    if (summary.totalEmails === 0) {
      return {
        skipped: false,
        totalEmails: 0,
        delivered: false,
        truncated: summary.truncated,
      };
    }

    const webhook = process.env.ALERT_WEBHOOK_URL;
    const deployment = convexDeploymentTag();
    const day = new Date().toISOString().slice(0, 10);
    const recorded = await ctx.runMutation(internal.opsAlerts.recordOpsAlert, {
      severity: "warning",
      event: "onboarding.unlinked_buyers",
      dedupeKey: `onboarding.unlinked_buyers:${day}`,
      message: `${summary.totalEmails} buyer(s) still have unclaimed packs. Open Admin → Students.`,
      source: "convex:unlinked-buyers-digest",
      dedupeWindowMs: DAY_MS,
      context: JSON.stringify({
        totalEmails: summary.totalEmails,
        totalPacks: summary.totalPacks,
        totalSeats: summary.totalSeats,
        truncated: summary.truncated,
        oldestAt: Number.isFinite(summary.oldestAt) ? summary.oldestAt : null,
        environment: deployment.environment,
        host: deployment.host,
      }),
    });

    if (!recorded.recorded || !recorded.alertId) {
      return {
        skipped: false,
        totalEmails: summary.totalEmails,
        delivered: false,
        truncated: summary.truncated,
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
        totalEmails: summary.totalEmails,
        delivered: false,
        truncated: summary.truncated,
      };
    }

    const content = [
      "⚠️ WARNING · onboarding.unlinked_buyers",
      `${summary.totalEmails} buyer(s) still have unclaimed packs (${summary.totalPacks} pack(s), ${summary.totalSeats} seat(s)).`,
      summary.truncated ? "List truncated — open Admin → Students." : "Open Admin → Students to link or send a claim email.",
      `env: ${deployment.environment} · ${deployment.host}`,
    ].join("\n");

    try {
      const response = await fetch(webhook, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          content: content.slice(0, 1900),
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
        totalEmails: summary.totalEmails,
        delivered,
        truncated: summary.truncated,
      };
    } catch (error) {
      await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
        id: recorded.alertId,
        delivered: false,
        error:
          error instanceof Error && error.name === "TimeoutError"
            ? "timeout"
            : "network_error",
      });
      return {
        skipped: false,
        totalEmails: summary.totalEmails,
        delivered: false,
        truncated: summary.truncated,
      };
    }
  },
});
