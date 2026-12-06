import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { createNotification } from "./notificationsCenter";

/**
 * W1c: one access-review notice per pack.
 *
 * D-2: sessions never expire. When a pack's review date passes with sessions
 * left, the student gets one email and one in-app item saying the sessions are
 * still theirs. `accessReviewNotifiedAt` makes it once-per-pack; the send is
 * keyed on the pack id so a retry cannot duplicate the email.
 *
 * A pack whose review date passed with zero sessions is handled by the expiry
 * sweep (seat release), not here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PER_RUN = 200;

export const listPacksForAccessReview = internalQuery({
  args: { now: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const now = args.now ?? Date.now();
    const limit = Math.min(Math.max(args.limit ?? MAX_PER_RUN, 1), MAX_PER_RUN);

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
          pack.accessReviewNotifiedAt === undefined
      )
      .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0))
      .slice(0, limit);

    return await Promise.all(
      due.map(async (pack) => {
        const [byUserId, instructor] = await Promise.all([
          ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", pack.userId))
            .first(),
          ctx.db.get(pack.instructorId),
        ]);
        const user =
          byUserId ??
          (await ctx.db
            .query("users")
            .withIndex("by_clerkId", (q) => q.eq("clerkId", pack.userId))
            .first());

        const placeholderEmail = pack.userId.startsWith("email:")
          ? pack.userId.slice("email:".length).trim()
          : null;

        return {
          packId: pack._id,
          userId: pack.userId,
          remainingSessions: pack.remainingSessions,
          expiresAt: pack.expiresAt ?? null,
          email: user?.email ?? placeholderEmail ?? null,
          instructorName: instructor?.name ?? "your instructor",
        };
      })
    );
  },
});

/** Records the notice after delivery (or when there is no address to email). */
export const markAccessReviewNotified = internalMutation({
  args: {
    packId: v.id("sessionPacks"),
    userId: v.string(),
    title: v.string(),
    body: v.string(),
  },
  handler: async (ctx, args) => {
    await createNotification(ctx, {
      userId: args.userId,
      kind: "access_review",
      title: args.title,
      body: args.body,
      href: "/dashboard",
      dedupeKey: `access-review:${args.packId}`,
    });
    await ctx.db.patch(args.packId, { accessReviewNotifiedAt: Date.now() });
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
 * Daily sweep. Inert until `RESEND_API_KEY` and a sender are configured, so a
 * missing config cannot mark packs as notified without delivering anything.
 */
export const sendAccessReviewNotices = internalAction({
  args: { now: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const apiKey = process.env.RESEND_API_KEY;
    const from =
      process.env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM ?? null;
    if (!apiKey || !from) {
      return { skipped: true, sent: 0, failed: 0, reason: "email_not_configured" };
    }

    const due = await ctx.runQuery(
      internal.accessReviewNotices.listPacksForAccessReview,
      { now: args.now }
    );

    let sent = 0;
    let failed = 0;

    for (const pack of due) {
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
            failed += 1;
            continue;
          }
        } catch {
          failed += 1;
          continue;
        }
      }

      await ctx.runMutation(internal.accessReviewNotices.markAccessReviewNotified, {
        packId: pack.packId,
        userId: pack.userId,
        title,
        body,
      });
      sent += 1;
    }

    return { skipped: false, sent, failed };
  },
});

/** Kept for the cron comment; 24h cadence is intentional. */
export const ACCESS_REVIEW_INTERVAL_MS = DAY_MS;
