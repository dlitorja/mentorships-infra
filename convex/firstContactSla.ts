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
 * message in the thread and staff are notified, so nobody is left waiting on a
 * silent instructor.
 *
 * The job only measures **in-app** messages. An instructor who emailed the
 * student but never opened the workspace will still be nudged — that is
 * intentional: the workspace is where the relationship and its history live.
 */

const NUDGE_AFTER_MS = 48 * 60 * 60 * 1000;
const ESCALATE_AFTER_MS = 96 * 60 * 60 * 1000;
const MAX_ROWS = 200;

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

    return await ctx.db
      .query("firstContactFollowUps")
      .withIndex("by_status_kickoffAt", (q) =>
        q.eq("status", "open").lte("kickoffAt", cutoff)
      )
      .take(limit);
  },
});

/**
 * True when the instructor posted anything in the thread after the kickoff.
 * Reads the most recent page only; a mentorship's early thread is far smaller
 * than the 100-message sample.
 */
export const getThreadState = internalQuery({
  args: { workspaceId: v.id("workspaces"), kickoffAt: v.number() },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("workspaceMessages")
      .withIndex("by_workspaceId", (q) => q.eq("workspaceId", args.workspaceId))
      .order("desc")
      .take(100);

    const instructorReplied = rows.some(
      (row) =>
        row.deletedAt === undefined &&
        row.senderRole === "instructor" &&
        row._creationTime >= args.kickoffAt
    );

    return { instructorReplied, sampled: rows.length };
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

/** Admin/support ids for the escalation notification. */
export const listStaffUserIds = internalQuery({
  args: {},
  handler: async (ctx) => {
    const admins = await ctx.db
      .query("users")
      .withIndex("by_role", (q) => q.eq("role", "admin"))
      .collect();
    const support = await ctx.db
      .query("users")
      .withIndex("by_role", (q) => q.eq("role", "support"))
      .collect();
    return [...admins, ...support]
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

async function sendEmail(args: {
  to: string;
  subject: string;
  html: string;
  text: string;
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

function nudgeEmail(followUp: Doc<"firstContactFollowUps">) {
  const workspaceUrl = `${appBaseUrl()}/workspace/${followUp.workspaceId}`;
  const subject = `${followUp.studentName} is waiting for an introduction`;
  const text = [
    `Hi ${followUp.instructorName},`,
    "",
    `${followUp.studentName} bought a mentorship with you two days ago and has not heard from you in the mentorship workspace yet.`,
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
        <div style="font-weight:700;margin-bottom:6px">${followUp.studentName} is waiting</div>
        <div style="color:#374151;line-height:1.6;margin-bottom:16px">
          They bought a mentorship with you two days ago and have not heard from you in the workspace yet.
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

/**
 * Hourly job. Resolves, nudges, or escalates each open follow-up.
 *
 * Idempotent at the row level: `markNudged` / `markEscalated` are the gates, so
 * a retried run does not email twice. Notification rows carry their own dedupe
 * keys.
 */
export const runFirstContactSla = internalAction({
  args: {},
  handler: async (ctx): Promise<{
    checked: number;
    resolved: number;
    nudged: number;
    escalated: number;
  }> => {
    const now = Date.now();
    const followUps: Doc<"firstContactFollowUps">[] = await ctx.runQuery(
      internal.firstContactSla.listOpenFollowUps,
      { now }
    );

    let resolved = 0;
    let nudged = 0;
    let escalated = 0;

    for (const followUp of followUps) {
      const state: { instructorReplied: boolean; sampled: number } =
        await ctx.runQuery(internal.firstContactSla.getThreadState, {
          workspaceId: followUp.workspaceId,
          kickoffAt: followUp.kickoffAt,
        });

      if (state.instructorReplied) {
        await ctx.runMutation(internal.firstContactSla.markResolved, {
          followUpId: followUp._id,
        });
        resolved += 1;
        continue;
      }

      if (followUp.nudgedAt === undefined) {
        if (followUp.instructorEmail) {
          const email = nudgeEmail(followUp);
          await sendEmail({
            to: followUp.instructorEmail,
            subject: email.subject,
            html: email.html,
            text: email.text,
          });
        }

        await ctx.runMutation(internal.notificationsCenter.create, {
          userId: followUp.instructorUserId,
          kind: "new_student",
          title: `${followUp.studentName} is waiting for an introduction`,
          body: "Post a short hello in the mentorship workspace.",
          href: `/workspace/${followUp.workspaceId}`,
          dedupeKey: `first_contact_nudge:${followUp.workspaceId}`,
        });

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
          instructorName: followUp.instructorName,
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
          body: `${followUp.instructorName} has not replied after 4 days.${
            posted.posted ? " An admin message was posted in the thread." : ""
          }`,
          href: "/admin/first-contact",
          dedupeKey: `first_contact_escalation:${followUp.workspaceId}`,
        });
      }

      const adminEmails = (process.env.ADMIN_EMAILS ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);

      if (adminEmails.length > 0) {
        const workspaceUrl = `${appBaseUrl()}/admin/workspaces/${followUp.workspaceId}`;
        const subject = `[Admin] No instructor reply — ${followUp.studentName} × ${followUp.instructorName}`;
        const text = [
          `${followUp.instructorName} has not posted in the mentorship workspace 96 hours after ${followUp.studentName} purchased.`,
          "",
          "An admin message has been posted in the thread.",
          workspaceUrl,
        ].join("\n");
        for (const email of adminEmails) {
          await sendEmail({
            to: email,
            subject,
            html: `<p>${text.replaceAll("\n", "<br/>")}</p>`,
            text,
          });
        }
      }

      await ctx.runMutation(internal.firstContactSla.markEscalated, {
        followUpId: followUp._id,
      });
      escalated += 1;
    }

    return { checked: followUps.length, resolved, nudged, escalated };
  },
});

/** Admin queue: open follow-ups that have been nudged or escalated. */
export const listFirstContactQueue = query({
  args: {},
  handler: async (ctx) => {
    await requireStaff(ctx);

    const rows = await ctx.db
      .query("firstContactFollowUps")
      .withIndex("by_status_kickoffAt", (q) => q.eq("status", "open"))
      .order("asc")
      .collect();

    return rows
      .filter(
        (row) => row.nudgedAt !== undefined || row.escalatedAt !== undefined
      )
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
