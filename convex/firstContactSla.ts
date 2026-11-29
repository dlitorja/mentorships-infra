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
 * message in the thread and admins are notified.
 *
 * The job only measures **in-app** messages. An instructor who emailed the
 * student but never opened the workspace will still be nudged — intentional:
 * the workspace is where the relationship and its history live.
 *
 * Email delivery is tracked separately from the nudge/escalation stamps so a
 * Resend failure cannot block the day-4 escalation, and a retry does not
 * re-send to recipients that already received the mail (Resend idempotency
 * key per follow-up + recipient).
 */

const NUDGE_AFTER_MS = 48 * 60 * 60 * 1000;
const ESCALATE_AFTER_MS = 96 * 60 * 60 * 1000;
const MAX_OPEN = 400;
const MAX_RECHECK = 100;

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
    const limit = Math.min(Math.max(args.limit ?? MAX_OPEN, 1), MAX_OPEN);

    return await ctx.db
      .query("firstContactFollowUps")
      .withIndex("by_status_kickoffAt", (q) =>
        q.eq("status", "open").lte("kickoffAt", cutoff)
      )
      .take(limit);
  },
});

/** Oldest-checked escalated rows, so resolution is still detected after day 4. */
export const listEscalatedToRecheck = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = Math.min(Math.max(args.limit ?? MAX_RECHECK, 1), MAX_RECHECK);
    return await ctx.db
      .query("firstContactFollowUps")
      .withIndex("by_status_lastCheckedAt", (q) => q.eq("status", "escalated"))
      .order("asc")
      .take(limit);
  },
});

/**
 * Thread + relationship state for one follow-up.
 *
 * - Instructor messages of ANY type via the senderRole index, newest first,
 *   skipping soft-deleted rows so a deleted file cannot hide an earlier live
 *   reply.
 * - Re-reads the workspace and its current instructor. A deleted/ended
 *   workspace, or a reassigned/removed instructor, closes the follow-up
 *   instead of nudging someone who no longer has access.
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

    const instructorMessages = await ctx.db
      .query("workspaceMessages")
      .withIndex("by_workspaceId_senderRole", (q) =>
        q.eq("workspaceId", args.workspaceId).eq("senderRole", "instructor")
      )
      .order("desc")
      .take(100);

    const instructorReplied = instructorMessages.some(
      (message) =>
        message.deletedAt === undefined &&
        message._creationTime >= args.kickoffAt
    );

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

export const markNudgedEmailSent = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.followUpId, {
      nudgedEmailSentAt: Date.now(),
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

export const markEscalationEmailSent = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.followUpId, {
      escalationEmailSentAt: Date.now(),
    });
  },
});

export const touchFollowUp = internalMutation({
  args: { followUpId: v.id("firstContactFollowUps") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.followUpId, { lastCheckedAt: Date.now() });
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

function adminEmail(params: {
  studentName: string;
  instructorName: string;
  workspaceId: string;
}) {
  const text = [
    `${params.instructorName} has not posted in the mentorship workspace 96 hours after ${params.studentName} purchased.`,
    "",
    "An admin message has been posted in the thread.",
    `${appBaseUrl()}/admin/workspaces/${params.workspaceId}`,
  ].join("\n");
  return {
    subject: `[Admin] No instructor reply — ${params.studentName} × ${params.instructorName}`,
    text,
    html: `<p>${escapeHtml(text).replaceAll("\n", "<br/>")}</p>`,
  };
}

/**
 * Hourly job.
 *
 * - Open rows: resolve on reply/relationship change, nudge at 48h, escalate at
 *   96h.
 * - Escalated rows: still re-checked (oldest first) for a reply or a closed
 *   workspace, so they leave the queue; email retries continue if a send
 *   failed earlier.
 *
 * Idempotency: `nudgedAt`/`escalatedAt` gate the work, `*EmailSentAt` gates the
 * sends, notification rows have dedupe keys, and Resend receives a per-recipient
 * idempotency key.
 */
export const runFirstContactSla = internalAction({
  args: {},
  handler: async (ctx): Promise<{
    checked: number;
    resolved: number;
    nudged: number;
    escalated: number;
    emailRetries: number;
  }> => {
    const now = Date.now();
    const open: Doc<"firstContactFollowUps">[] = await ctx.runQuery(
      internal.firstContactSla.listOpenFollowUps,
      { now }
    );
    const escalatedRows: Doc<"firstContactFollowUps">[] = await ctx.runQuery(
      internal.firstContactSla.listEscalatedToRecheck,
      {}
    );

    let resolved = 0;
    let nudged = 0;
    let escalated = 0;
    let emailRetries = 0;

    async function processFollowUp(
      followUp: Doc<"firstContactFollowUps">
    ): Promise<"resolved" | "nudged" | "escalated" | "touched"> {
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
        state.currentInstructorUserId !== followUp.instructorUserId;

      if (state.instructorReplied || relationshipChanged) {
        await ctx.runMutation(internal.firstContactSla.markResolved, {
          followUpId: followUp._id,
        });
        return "resolved";
      }

      const instructorEmail = state.instructorEmail ?? followUp.instructorEmail;
      const instructorName = state.instructorName ?? followUp.instructorName;

      // --- Nudge (48h) ---
      if (followUp.nudgedAt === undefined) {
        if (instructorEmail && followUp.nudgedEmailSentAt === undefined) {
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
          if (result.ok || result.skipped) {
            await ctx.runMutation(internal.firstContactSla.markNudgedEmailSent, {
              followUpId: followUp._id,
            });
          } else {
            emailRetries += 1;
          }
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
        return "nudged";
      }

      // Retry a nudge email that failed after the stamp was written.
      if (followUp.nudgedEmailSentAt === undefined && instructorEmail) {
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
        if (result.ok || result.skipped) {
          await ctx.runMutation(internal.firstContactSla.markNudgedEmailSent, {
            followUpId: followUp._id,
          });
        } else {
          emailRetries += 1;
        }
      }

      // --- Escalation (96h) ---
      let didEscalate = false;

      if (now - followUp.kickoffAt >= ESCALATE_AFTER_MS) {
        if (followUp.escalatedAt === undefined) {
          didEscalate = true;
          const posted = await ctx.runMutation(
            internal.firstContactSla.postEscalationMessage,
            { workspaceId: followUp.workspaceId, instructorName }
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
              dedupeKey: `first_contact_escalation:${followUp.workspaceId}:${staffId}`,
            });
          }

          await ctx.runMutation(internal.firstContactSla.markEscalated, {
            followUpId: followUp._id,
          });
        }

        if (followUp.escalationEmailSentAt === undefined) {
          const adminEmails = (process.env.ADMIN_EMAILS ?? "")
            .split(",")
            .map((value) => value.trim())
            .filter(Boolean);

          if (adminEmails.length > 0) {
            const email = adminEmail({
              studentName: followUp.studentName,
              instructorName,
              workspaceId: followUp.workspaceId,
            });
            let failed = false;
            for (const to of adminEmails) {
              const result = await sendEmail({
                to,
                subject: email.subject,
                html: email.html,
                text: email.text,
                idempotencyKey: `first-contact-admin:${followUp._id}:${to}`,
              });
              if (!result.ok && !result.skipped) failed = true;
            }
            if (!failed) {
              await ctx.runMutation(
                internal.firstContactSla.markEscalationEmailSent,
                { followUpId: followUp._id }
              );
            } else {
              emailRetries += 1;
            }
          } else {
            await ctx.runMutation(
              internal.firstContactSla.markEscalationEmailSent,
              { followUpId: followUp._id }
            );
          }
        }
      }

      await ctx.runMutation(internal.firstContactSla.touchFollowUp, {
        followUpId: followUp._id,
      });
      return didEscalate ? "escalated" : "touched";
    }

    for (const followUp of open) {
      const result = await processFollowUp(followUp);
      if (result === "resolved") resolved += 1;
      else if (result === "nudged") nudged += 1;
      else if (result === "escalated") escalated += 1;
    }

    for (const followUp of escalatedRows) {
      const result = await processFollowUp(followUp);
      if (result === "resolved") resolved += 1;
    }

    return {
      checked: open.length + escalatedRows.length,
      resolved,
      nudged,
      escalated,
      emailRetries,
    };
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
