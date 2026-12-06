import { internalAction, internalMutation } from "./_generated/server";
import type { ActionCtx, MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { createNotification } from "./notificationsCenter";
import { convexDeploymentTag } from "./opsAlerts";
import type { Id } from "./_generated/dataModel";

/**
 * W1c: one access-review notice per pack.
 *
 * D-2: sessions never expire. When a pack's review date passes with sessions
 * left, the student gets one email and one in-app item saying the sessions are
 * still theirs.
 *
 * Delivery is two-phase so a crash cannot silently duplicate or drop the email:
 *  1. `claimDueAccessReviewPacks` leases up to N due packs for 15 minutes and
 *     rotates persistent failures behind unattempted packs.
 *  2. The action sends with a pack-keyed Resend idempotency key, then marks the
 *     pack notified (clearing the lease). A failed/interrupted attempt releases
 *     the lease, and the next 15-minute run retries inside Resend's 24-hour
 *     idempotency window, so the retry dedupes instead of double-sending.
 */

const MAX_PER_RUN = 200;
const CLAIM_LEASE_MS = 15 * 60 * 1000;

type ClaimedPack = {
  packId: Id<"sessionPacks">;
  userId: string;
  remainingSessions: number;
  expiresAt: number | null;
  email: string | null;
  instructorName: string;
};

async function findUserForPack(
  ctx: QueryCtx | MutationCtx,
  pack: { userId: string }
) {
  const placeholderEmail = pack.userId.startsWith("email:")
    ? pack.userId.slice("email:".length).trim()
    : null;

  const byUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", pack.userId))
    .first();
  const byClerkId = await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", pack.userId))
    .first();
  const byEmail = placeholderEmail
    ? await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", placeholderEmail))
        .first()
    : null;

  return { user: byUserId ?? byClerkId ?? byEmail, placeholderEmail };
}

function notifyUserIdFor(
  pack: { userId: string },
  user: { userId?: string; clerkId?: string } | null
): string {
  if (user?.userId?.startsWith("user_")) return user.userId;
  if (user?.clerkId?.startsWith("user_")) return user.clerkId;
  return pack.userId;
}

type SendResult = {
  skipped: boolean;
  claimed: number;
  sent: number;
  failed: number;
  reason?: string;
};

export const claimDueAccessReviewPacks = internalMutation({
  args: { now: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const limit = Math.min(Math.max(args.limit ?? MAX_PER_RUN, 1), MAX_PER_RUN);
    const claimable = now - CLAIM_LEASE_MS;

    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .collect();

    const due = packs
      .filter(
        (pack) =>
          pack.deletedAt === undefined &&
          pack.remainingSessions > 0 &&
          typeof pack.expiresAt === "number" &&
          pack.expiresAt <= now &&
          pack.accessReviewNotifiedAt === undefined &&
          (pack.accessReviewNoticeClaimedAt === undefined ||
            pack.accessReviewNoticeClaimedAt < claimable)
      )
      // Unattempted first, then longest-waiting; a failed pack cannot keep
      // taking every slot while newer ones go unseen.
      .sort((a, b) => {
        const attempted =
          (a.accessReviewNoticeLastAttemptAt ?? 0) -
          (b.accessReviewNoticeLastAttemptAt ?? 0);
        return attempted !== 0 ? attempted : (a.expiresAt ?? 0) - (b.expiresAt ?? 0);
      })
      .slice(0, limit);

    const claimed: ClaimedPack[] = [];
    for (const pack of due) {
      await ctx.db.patch(pack._id, {
        accessReviewNoticeClaimedAt: now,
        accessReviewNoticeLastAttemptAt: now,
      });

      const [{ user, placeholderEmail }, instructor] = await Promise.all([
        findUserForPack(ctx, pack),
        ctx.db.get(pack.instructorId),
      ]);
      claimed.push({
        packId: pack._id,
        userId: pack.userId,
        remainingSessions: pack.remainingSessions,
        expiresAt: pack.expiresAt ?? null,
        email: user?.email ?? placeholderEmail ?? null,
        instructorName: instructor?.name ?? "your instructor",
      });
    }

    return claimed;
  },
});

/** Records the notice after delivery; clears the lease. */
export const markAccessReviewNotified = internalMutation({
  args: {
    packId: v.id("sessionPacks"),
    title: v.string(),
    body: v.string(),
  },
  handler: async (ctx, args) => {
    // Re-resolve at write time: the buyer may have linked between the claim
    // and the send, in which case the pack now belongs to a Clerk id.
    const pack = await ctx.db.get(args.packId);
    if (!pack) return;
    const { user } = await findUserForPack(ctx, pack);
    await createNotification(ctx, {
      userId: notifyUserIdFor(pack, user),
      kind: "access_review",
      title: args.title,
      body: args.body,
      href: "/dashboard",
      dedupeKey: `access-review:${args.packId}`,
    });
    await ctx.db.patch(args.packId, {
      accessReviewNotifiedAt: Date.now(),
      accessReviewNoticeClaimedAt: undefined,
    });
  },
});

/** Failed or interrupted send: make the pack claimable again on the next run. */
export const releaseAccessReviewClaim = internalMutation({
  args: { packId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.packId, { accessReviewNoticeClaimedAt: undefined });
  },
});

function appBaseUrl(): string {
  return (
    process.env.APP_URL ??
    process.env.NEXT_PUBLIC_APP_URL ??
    process.env.NEXT_PUBLIC_URL ??
    process.env.CONVEX_SITE_URL ??
    "https://dev.mentorships.huckleberry.art"
  ).replace(/\/+$/, "");
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

/**
 * Alarm on config drift. Without this the cron returns `skipped` every 15
 * minutes and nobody notices that notices stopped. Deduped daily; the health
 * endpoint `/api/health/email` exposes the same booleans.
 */
async function alertMissingEmailConfig(
  ctx: ActionCtx,
  args: { resendConfigured: boolean; senderConfigured: boolean }
): Promise<void> {
  const deployment = convexDeploymentTag();
  const recorded = await ctx.runMutation(internal.opsAlerts.recordOpsAlert, {
    severity: "warning",
    event: "email.access_review.config",
    dedupeKey: "email.access_review.config",
    message:
      "Access-review notices are not sending: Convex is missing RESEND_API_KEY or a sender (EMAIL_FROM_TRANSACTIONAL / EMAIL_FROM).",
    source: "convex:access-review-notices",
    dedupeWindowMs: 24 * 60 * 60 * 1000,
    context: JSON.stringify({ ...args, ...deployment }),
  });
  if (!recorded.recorded || !recorded.alertId) return;

  const webhook = process.env.ALERT_WEBHOOK_URL;
  if (!webhook) {
    await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
      id: recorded.alertId,
      delivered: false,
      error: "ALERT_WEBHOOK_URL not configured",
    });
    return;
  }

  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: [
          "⚠️ WARNING · email.access_review.config",
          `Access-review notices are not sending: ${
            args.resendConfigured ? "sender missing" : "Resend key missing"
          }.`,
          `env: ${deployment.environment} · ${deployment.host}`,
        ].join("\n"),
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(5000),
    });
    await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
      id: recorded.alertId,
      delivered: response.ok,
      error: response.ok ? undefined : `http_${response.status}`,
    });
  } catch (error) {
    await ctx.runMutation(internal.opsAlerts.markOpsAlertDelivered, {
      id: recorded.alertId,
      delivered: false,
      error:
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network_error",
    });
  }
}

/**
 * 15-minute sweep. Inert until `RESEND_API_KEY` and a sender are configured,
 * and it does not lease packs when inert, so a config fix retries.
 */
export const sendAccessReviewNotices = internalAction({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args): Promise<SendResult> => {
    const apiKey = process.env.RESEND_API_KEY;
    // `||`, not `??`: an empty preferred row must fall through to EMAIL_FROM,
    // matching the health route and the web sender resolution.
    const from =
      process.env.EMAIL_FROM_TRANSACTIONAL || process.env.EMAIL_FROM || null;
    if (!apiKey || !from) {
      await alertMissingEmailConfig(ctx, {
        resendConfigured: Boolean(apiKey),
        senderConfigured: Boolean(from),
      });
      return { skipped: true, claimed: 0, sent: 0, failed: 0, reason: "email_not_configured" };
    }

    const claimed: ClaimedPack[] = await ctx.runMutation(
      internal.accessReviewNotices.claimDueAccessReviewPacks,
      { now: args.now }
    );

    let sent = 0;
    let failed = 0;

    for (const pack of claimed) {
      const sessions = `${pack.remainingSessions} session${
        pack.remainingSessions === 1 ? "" : "s"
      }`;
      const instructor = escapeHtml(pack.instructorName);
      const title = `${sessions} with ${pack.instructorName} are still yours`;
      const body = `You still have ${sessions} with ${pack.instructorName}. They're yours — book whenever you're ready. Taking a break? Reply and we'll pause your seat.`;

      if (pack.email) {
        const url = `${appBaseUrl()}/dashboard`;
        const html = `
          <div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;max-width:640px;margin:0 auto;padding:24px;color:#111827">
            <div style="font-size:18px;font-weight:700;margin-bottom:12px">Huckleberry Mentorships</div>
            <div style="padding:16px;border:1px solid #E5E7EB;border-radius:12px">
              <div style="font-weight:700;margin-bottom:6px">Your ${sessions} are still yours</div>
              <div style="color:#374151;line-height:1.6;margin-bottom:16px">
                You still have ${sessions} with ${instructor}. They're yours — book whenever you're ready.
                Taking a break? Reply and we'll pause your seat.
              </div>
              <a href="${url}" style="display:inline-block;background:#111827;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Open my dashboard</a>
            </div>
            <div style="color:#6B7280;font-size:12px;margin-top:12px">No deadline — sessions are not forfeited.</div>
          </div>`;
        const text = `${title}\n\n${body}\n\n${url}`;

        try {
          const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              "Idempotency-Key": `access-review:${pack.packId}`,
            },
            body: JSON.stringify({
              from,
              to: pack.email,
              subject: title,
              html,
              text,
              headers: { "X-Email-Type": "access_review" },
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!response.ok) {
            const summary = await response.text().catch(() => "");
            console.error("Access-review notice failed", {
              packId: pack.packId,
              status: response.status,
              summary: summary.slice(0, 200),
            });
            failed += 1;
            await ctx.runMutation(
              internal.accessReviewNotices.releaseAccessReviewClaim,
              { packId: pack.packId }
            );
            continue;
          }
        } catch (error) {
          console.error("Access-review notice failed", {
            packId: pack.packId,
            summary: error instanceof Error ? error.name : "network_error",
          });
          failed += 1;
          await ctx.runMutation(
            internal.accessReviewNotices.releaseAccessReviewClaim,
            { packId: pack.packId }
          );
          continue;
        }
      }

      await ctx.runMutation(internal.accessReviewNotices.markAccessReviewNotified, {
        packId: pack.packId,
        title,
        body,
      });
      sent += 1;
    }

    return { skipped: false, claimed: claimed.length, sent, failed };
  },
});
