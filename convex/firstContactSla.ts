import {
  internalAction,
  internalMutation,
  internalQuery,
  query,
} from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { createNotification } from "./notificationsCenter";

/**
 * First-contact SLA.
 *
 * A purchase posts an introduction into the mentorship workspace. If the
 * instructor has not posted anything 48 hours later, they get a nudge (email +
 * in-app). At 96 hours with still no reply, the student gets an admin-authored
 * message in the thread and admins are notified, so nobody is left waiting on a
 * silent instructor.
 *
 * The job only measures **in-app** messages. An instructor who emailed the
 * student but never opened the workspace will still be nudged — that is
 * intentional: the workspace is where the relationship and its history live.
 */

const NUDGE_AFTER_MS = 48 * 60 * 60 * 1000;
const ESCALATE_AFTER_MS = 96 * 60 * 60 * 1000;
const MAX_ROWS = 500;

async function requireStaff(ctx: QueryCtx | MutationCtx): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");

  const byUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
    .first();
  if (byUserId?.role === "admin" || byUserId?.role === "support") {
    return identity.subject;
  }

  const byClerkId = await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", identity.subject))
    .collect();
  const linked = byClerkId.find(
    (row) => row.role === "admin" || row.role === "support"
  );
  if (!linked) throw new Error("Forbidden: admin or support role required");
  return identity.subject;
}

export const listOpenFollowUps = internalQuery({
  args: { now: v.number(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cutoff = args.now - NUDGE_AFTER_MS;
    const limit = Math.min(Math.max(args.limit ?? MAX_ROWS, 1), MAX_ROWS);

    // Only `open` rows. Escalated rows move to the admin queue and stop
    // consuming the hourly batch, so 500 silent instructors cannot starve
    // later purchases of their nudge.
    return await ctx.db
      .query("firstContactFollowUps")
      .withIndex("by_status_kickoffAt", (q) =>
        q.eq("status", "open").lte("kickoffAt", cutoff)
      )
      .take(limit);
  },
});

/**
 * Thread + relationship state for one follow-up.
 *
 * - Looks for instructor messages of ANY type via the senderRole index, so an
 *   early reply cannot be pushed out of a newest-N window by later chatter.
 * - Re-reads the workspace and its current instructor. A deleted/ended
 *   workspace, or a reassigned instructor, closes the follow-up instead of
 *   nudging someone who no longer has access.
 */
export const getFollowUpState = internalQuery({
  args: { workspaceId: v.id("workspaces"), kickoffAt: v.number() },
  handler: async (ctx, args) => {
    const workspace = await ctx.db.get(args.workspaceId);
    const workspaceActive =
      workspace !== null &&
      workspace.deletedAt === undefined &&
      workspace.endedAt === undefined;

    let currentInstructorUserId: string | null = null;
    let instructorEmail: string | null = null;
    let instructorName: string | null = null;

    if (workspace?.instructorId) {
      const instructor = await ctx.db.get(workspace.instructorId);
      currentInstructorUserId = instructor?.userId ?? null;
      instructorEmail = instructor?.email ?? null;
      instructorName = instructor?.name ?? null;
    }

    const latestInstructorMessage = await ctx.db
      .query("workspaceMessages")
      .withIndex("by_workspaceId_senderRole", (q) =>
        q.eq("workspaceId", args.workspaceId).eq("senderRole", "instructor")
      )
      .order("desc")
      .first();

    const instructorReplied =
      latestInstructorMessage !== null &&
      latestInstructorMessage.deletedAt === undefined &&
      latestInstructorMessage._creationTime >= args.kickoffAt;

    return {
      workspaceActive,
      instructorReplied,
      currentInstructorUserId,
      instructorEmail,
      instructorName,
    };
  },
});

export const markResolved = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.patch(args.followUpId, {
      status: "resolved",
      resolvedAt: now,
      lastCheckedAt: now,
    });
  },
});

export const markNudged = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.followUpId, {
      nudgedAt: Date.now(),
      lastCheckedAt: Date.now(),
    });
  },
});

export const markEscalated = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.followUpId, {
      status: "escalated",
      escalatedAt: Date.now(),
      lastCheckedAt: Date.now(),
    });
  },
});

/** Posts the day-4 message the student sees when their instructor is silent. */
export const postEscalationMessage = internalMutation({
  args: {
    workspaceId: v.id("workspaces"),
    instructorName: v.string(),
  },
  handler: async (ctx, args) => {
    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace || workspace.deletedAt !== undefined) return { posted: false };

    const recent = await ctx.db
      .query("workspaceMessages")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId))
      .order("desc")
      .take(50);

    if (
      recent.some(
        (message) =>
          message.type === "system" &&
          message.systemEventKind === "first_contact_escalation"
      )
    ) {
      return { posted: false };
    }

    await ctx.db.insert("workspaceMessages", {
      workspaceId: args.workspaceId,
      userId: "system",
      type: "system",
      systemEventKind: "first_contact_escalation",
      senderRole: "admin",
      content:
        `Our team has reached out to ${args.instructorName} on your behalf. ` +
        `You don't need to wait to get started — you can book your first session from the Calendar, ` +
        `and support is in this thread if you need anything.`,
    });

    return { posted: true };
  },
});

/**
 * Admin ids for the escalation notification.
 *
 * Admins only: the `/admin` layout redirects support users, so notifying
 * support would send them to a page they cannot open.
 */
export const listStaffUserIds = internalQuery({
  args: {},
  handler: async (ctx) => {
    const admins = await ctx.db
      .query("users")
      .withIndex("by_role", (q) => q.eq("role", "admin"))
      .collect();

    return admins
      .map((row) => row.userId)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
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

async function sendEmail(args: {
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
}): Promise<{ ok: boolean; skipped?: boolean }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from =
    process.env.EMAIL_FROM_TRANSACTIONAL ?? process.env.EMAIL_FROM ?? null;
  if (!apiKey || !from) return { ok: false, skipped: true };

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      // Resend dedupes re-deliveries for 24h. Combined with "do not stamp on
      // failure", a retry after a rate limit cannot double-send.
      "Idempotency-Key": args.idempotencyKey,
    },
    body: JSON.stringify({
      from,
      to: args.to,
      subject: args.subject,
      html: args.html,
      text: args.text,
      headers: { "X-Email-Type": "first_contact_sla" },
    }),
  });

  return { ok: response.ok };
}

function nudgeEmail(args: {
  instructorName: string;
  studentName: string;
  workspaceId: string;
}) {
  const safeInstructor = escapeHtml(args.instructorName);
  const safeStudent = escapeHtml(args.studentName);
  const workspaceUrl = `${appBaseUrl()}/workspace/${args.workspaceId}`;

  const subject = `${args.studentName} is waiting for an introduction`;
  const text = [
    `Hi ${args.instructorName},`,
    "",
    `${args.studentName} bought a mentorship with you two days ago and has not heard from you in the mentorship workspace yet.`,
    "",
    `Please post a short hello and suggest a first session: ${workspaceUrl}`,
    "",
    "If you already emailed them, a quick note in the workspace keeps everything in one place.",
    "",
    "Huckleberry Mentorships",
  ].join("\n");

  const html = `
    <div style="font-family:ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial;max-width:640px;margin:0 auto;padding:24px;color:#111827">
      <div style="font-size:18px;font-weight:700;margin-bottom:12px">Huckleberry Mentorships</div>
      <div style="padding:16px;border:1px solid #E5E7EB;border-radius:12px">
        <div style="font-weight:700;margin-bottom:6px">${safeStudent} is waiting</div>
        <div style="color:#374151;line-height:1.6;margin-bottom:16px">
          Hi ${safeInstructor} — they bought a mentorship with you two days ago and have not heard from you in the workspace yet.
        </div>
        <a href="${workspaceUrl}" style="display:inline-block;padding:12px 16px;background:#111827;color:#fff;border-radius:10px;text-decoration:none;font-weight:600">Say hello in the workspace</a>
        <p style="margin:16px 0 0 0;color:#6B7280;font-size:13px">
          If you already emailed them, a quick note in the workspace keeps the history together.
        </p>
      </div>
    </div>
  `.trim();

  return { subject, text, html };
}

function adminEscalationText(args: {
  studentName: string;
  instructorName: string;
  workspaceId: string;
}): string {
  return [
    `${args.instructorName} has not posted in the mentorship workspace 96 hours after ${args.studentName} purchased.`,
    "",
    "An admin message has been posted in the thread.",
    `${appBaseUrl()}/admin/workspaces/${args.workspaceId}`,
  ].join("\n");
}

/**
 * Hourly job. Resolves, nudges, or escalates each open follow-up.
 *
 * Idempotency:
 * - `nudgedAt` / `escalatedAt` gate repeat work.
 * - Email sends carry stable Resend idempotency keys, and the row is not
 *   stamped when a send fails (except for "not configured"), so a transient
 *   failure retries without double-sending to recipients that already got it.
 * - Notification rows and the escalation chat message have their own guards.
 */
export const runFirstContactSla = internalAction({
  args: {},
  handler: async (ctx): Promise<{
    checked: number;
    resolved: number;
    nudged: number;
    escalated: number;
    retriedLater: number;
  }> => {
    const now = Date.now();
    const followUps: Doc<"firstContactFollowUps">[] = await ctx.runQuery(
      internal.firstContactSla.listOpenFollowUps,
      { now }
    );

    let resolved = 0;
    let nudged = 0;
    let escalated = 0;
    let retriedLater = 0;

    for (const followUp of followUps) {
      const state: {
        workspaceActive: boolean;
        instructorReplied: boolean;
        currentInstructorUserId: string | null;
        instructorEmail: string | null;
        instructorName: string | null;
      } = await ctx.runQuery(internal.firstContactSla.getFollowUpState, {
        workspaceId: followUp.workspaceId,
        kickoffAt: followUp.kickoffAt,
      });

      const relationshipChanged =
        !state.workspaceActive ||
        (state.currentInstructorUserId !== null &&
          state.currentInstructorUserId !== followUp.instructorUserId);

      if (state.instructorReplied || relationshipChanged) {
        await ctx.runMutation(internal.firstContactSla.markResolved, {
          followUpId: followUp._id,
        });
        resolved += 1;
        continue;
      }

      const instructorEmail = state.instructorEmail ?? followUp.instructorEmail;
      const instructorName = state.instructorName ?? followUp.instructorName;

      if (followUp.nudgedAt === undefined) {
        let emailFailed = false;

        if (instructorEmail) {
          const email = nudgeEmail({
            instructorName,
            studentName: followUp.studentName,
            workspaceId: followUp.workspaceId,
          });
          const result = await sendEmail({
            to: instructorEmail,
            subject: email.subject,
            html: email.html,
            text: email.text,
            idempotencyKey: `first-contact-nudge:${followUp._id}`,
          });
          emailFailed = !result.ok && !result.skipped;
        }

        await ctx.runMutation(internal.notificationsCenter.create, {
          userId: followUp.instructorUserId,
          kind: "new_student",
          title: `${followUp.studentName} is waiting for an introduction`,
          body: "Post a short hello in the mentorship workspace.",
          href: `/workspace/${followUp.workspaceId}`,
          dedupeKey: `first_contact_nudge:${followUp.workspaceId}`,
        });

        if (emailFailed) {
          // Leave `nudgedAt` unset so the next run retries the email; the
          // in-app row is already deduped.
          retriedLater += 1;
          continue;
        }

        await ctx.runMutation(internal.firstContactSla.markNudged, {
          followUpId: followUp._id,
        });
        nudged += 1;
        continue;
      }

      const overdue =
        now - followUp.kickoffAt >= ESCALATE_AFTER_MS &&
        followUp.escalatedAt === undefined;

      if (!overdue) continue;

      const posted = await ctx.runMutation(
        internal.firstContactSla.postEscalationMessage,
        {
          workspaceId: followUp.workspaceId,
          instructorName,
        }
      );

      const staffIds = await ctx.runQuery(
        internal.firstContactSla.listStaffUserIds,
        {}
      );
      for (const staffId of staffIds) {
        await ctx.runMutation(internal.notificationsCenter.create, {
          userId: staffId,
          kind: "fulfilment_problem",
          title: `No instructor reply: ${followUp.studentName}`,
          body: `${instructorName} has not replied after 4 days.${
            posted.posted ? " An admin message was posted in the thread." : ""
          }`,
          href: "/admin/first-contact",
          // Per-recipient: a shared key would let the first insert suppress
          // every other admin.
          dedupeKey: `first_contact_escalation:${followUp.workspaceId}:${staffId}`,
        });
      }

      const adminEmails = (process.env.ADMIN_EMAILS ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

      let adminEmailFailed = false;
      if (adminEmails.length > 0) {
        const text = adminEscalationText({
          studentName: followUp.studentName,
          instructorName,
          workspaceId: followUp.workspaceId,
        });
        const html = `<p>${escapeHtml(text).replaceAll("\n", "<br/>")}</p>`;
        const subject = `[Admin] No instructor reply — ${followUp.studentName} × ${instructorName}`;

        for (const email of adminEmails) {
          const result = await sendEmail({
            to: email,
            subject,
            html,
            text,
            idempotencyKey: `first-contact-admin:${followUp._id}:${email}`,
          });
          if (!result.ok && !result.skipped) adminEmailFailed = true;
        }
      }

      if (adminEmailFailed) {
        // The message and staff bell items are already in place and deduped;
        // retry only moves the row to `escalated` once email delivery works.
        retriedLater += 1;
        continue;
      }

      await ctx.runMutation(internal.firstContactSla.markEscalated, {
        followUpId: followUp._id,
      });
      escalated += 1;
    }

    return { checked: followUps.length, resolved, nudged, escalated, retriedLater };
  },
});

/** Admin queue: open + escalated follow-ups that have been nudged/escalated. */
export const listFirstContactQueue = query({
  args: {},
  handler: async (ctx) => {
    await requireStaff(ctx);

    const [open, escalated] = await Promise.all([
      ctx.db
        .query("firstContactFollowUps")
        .withIndex("by_status_kickoffAt", (q) => q.eq("status", "open"))
        .collect(),
      ctx.db
        .query("firstContactFollowUps")
        .withIndex("by_status_kickoffAt", (q) => q.eq("status", "escalated"))
        .collect(),
    ]);

    return [...open, ...escalated]
      .filter(
        (row) => row.nudgedAt !== undefined || row.escalatedAt !== undefined
      )
      .sort((a, b) => a.kickoffAt - b.kickoffAt)
      .map((row) => ({
        followUpId: row._id,
        workspaceId: row.workspaceId,
        studentName: row.studentName,
        studentUserId: row.studentUserId,
        instructorName: row.instructorName,
        instructorUserId: row.instructorUserId,
        kickoffAt: row.kickoffAt,
        nudgedAt: row.nudgedAt ?? null,
        escalatedAt: row.escalatedAt ?? null,
      }));
  },
});
