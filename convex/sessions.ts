import { query, mutation, internalAction, internalQuery, internalMutation } from "./_generated/server";
import type { QueryCtx, MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import type { Id, Doc } from "./_generated/dataModel";
import {
  resolveActiveWorkspaceForPair,
  resolveSessionWorkspaceForPair,
} from "./workspaces";
import {
  resolveSessionWorkspace,
  resolveWorkspaceForNewSession,
} from "./lib/sessionWorkspace";
import { DEFAULT_RECORDING_RETENTION_DAYS } from "./recordingRetention";
import { isAdminUser } from "./admin";
import { assertSessionCanOutliveCall } from "./videoSessionExpiry";
import { createNotification } from "./notificationsCenter";
import { writeAuditLog, type AuditLogActorRole } from "./auditLog";
import {
  buildSessionChangeCutoffBlockedResult,
  evaluateSessionChangeCutoff,
  type SessionChangeAction,
  type SessionChangeCutoffBlockedResult,
} from "../apps/platform/lib/neetocal/session-change-cutoff";

/**
 * Identity comparison convention used throughout this file.
 *
 * Convex guidelines recommend `identity.tokenIdentifier` for
 * auth-linked database lookups because it is the canonical stable
 * identifier. In this codebase, however, the values stored against
 * `instructors.userId`, `workspaces.ownerId`, and
 * `sessions.studentId` are the **bare Clerk user IDs** (e.g.
 * `user_3FeL3ri6RljSpv3HDKxmWfnVPi7`) — written by
 * `scripts/seed-test-workspaces.ts:12` and the Clerk lifecycle
 * handler in `apps/platform/inngest/functions/clerk-user-instructor-lifecycle.ts`.
 *
 * For Convex 1.x with Clerk, `identity.subject` carries that bare
 * Clerk user ID, while `identity.tokenIdentifier` carries the
 * issuer-prefixed canonical form
 * (`https://clerk.<subdomain>|user_...`). The two are not
 * byte-equal, so a comparison against `instructor.userId` only
 * matches `identity.subject`. This file uses `identity.subject`
 * everywhere accordingly. Other files (`convex/bookings.ts`,
 * `convex/instructors.ts`, `convex/seatReservations.ts`,
 * `convex/instructorResources.ts`) already follow this convention;
 * see the matching comment block in `convex/instructors.ts:43-58`
 * for the cross-file rationale.
 *
 * Deviation from the guideline is acceptable here because the
 * stored shape is the bare Clerk ID; switching the storage layer
 * to the canonical tokenIdentifier is a wider refactor that would
 * touch every `seed` / webhook / admin mutation and is out of
 * scope for the PR #6-pre P1 fix.
 */

/** Returns a session by its ID. */
export const getSessionById = query({
  args: { id: v.id("sessions") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Returns all sessions for a given student. */
export const getStudentSessions = query({
  args: { studentId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("sessions")
      .withIndex("by_studentId", (q) => q.eq("studentId", args.studentId))
      .collect();
  },
});

/** Returns all sessions for a given instructor. */
export const getInstructorSessions = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      return [];
    }

    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot access another instructor's sessions");
    }

    return await ctx.db
      .query("sessions")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns upcoming scheduled sessions for an instructor with student info. */
export const getInstructorUpcomingSessions = query({
  args: {
    instructorId: v.id("instructors"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      return [];
    }

    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot access another instructor's sessions");
    }

    const limit = args.limit ?? 10;
    const now = Date.now();

    const allSessions = await ctx.db
      .query("sessions")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .filter((q) =>
        q.and(
          q.eq(q.field("status"), "scheduled"),
          q.gt(q.field("scheduledAt"), now)
        )
      )
      .collect();

    const upcoming = allSessions
      .sort((a, b) => a.scheduledAt - b.scheduledAt)
      .slice(0, limit);

    const sessionsWithData = await Promise.all(
      upcoming.map(async (session) => {
        const studentUser = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", session.studentId))
          .first();

        const sessionPack = session.sessionPackId
          ? await ctx.db.get(session.sessionPackId)
          : null;

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          status: session.status,
          studentEmail: studentUser?.email ?? null,
          remainingSessions: sessionPack?.remainingSessions ?? null,
        };
      })
    );

    return sessionsWithData;
  },
});

/** Returns past sessions (completed/canceled/no_show) for an instructor within a time window. */
export const getInstructorPastSessions = query({
  args: {
    instructorId: v.id("instructors"),
    limit: v.optional(v.number()),
    days: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return [];
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      return [];
    }

    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot access another instructor's sessions");
    }

    const limit = args.limit ?? 10;
    const days = args.days ?? 30;
    const cutoff = Date.now() - (days * 24 * 60 * 60 * 1000);

    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_instructorId_status_scheduledAt", (q) =>
        q.eq("instructorId", args.instructorId)
      )
      .collect();

    const pastSessions = sessions
      .filter((session) =>
        (session.status === "completed" ||
          session.status === "canceled" ||
          session.status === "no_show") &&
        session.scheduledAt >= cutoff
      )
      .sort((a, b) => {
        const aTime = a.completedAt || a.canceledAt || a.scheduledAt;
        const bTime = b.completedAt || b.canceledAt || b.scheduledAt;
        return bTime - aTime;
      })
      .slice(0, limit);

    const sessionsWithData = await Promise.all(
      pastSessions.map(async (session) => {
        const studentUser = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", session.studentId))
          .first();

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          completedAt: session.completedAt,
          canceledAt: session.canceledAt,
          status: session.status,
          studentEmail: studentUser?.email ?? null,
          notes: session.notes ?? null,
        };
      })
    );

    return sessionsWithData;
  },
});

export type InstructorAllSession = {
  id: Id<"sessions">;
  scheduledAt: number;
  status: "scheduled" | "completed" | "canceled" | "no_show";
  notes: string | null;
  recordingUrl: string | null;
  completedAt: number | null;
  canceledAt: number | null;
  studentEmail: string | null;
  remainingSessions: number | null;
  sessionPackId: Id<"sessionPacks">;
};

/** Returns all sessions for an instructor with student info and session pack data, paginated by scheduledAt descending. */
export const getInstructorAllSessions = query({
  args: {
    instructorId: v.id("instructors"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const instructor = await ctx.db.get(args.instructorId);
    if (!instructor) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    if (instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot access another instructor's sessions");
    }

    const page = await ctx.db
      .query("sessions")
      .withIndex("by_instructorId_scheduledAt", (q) => q.eq("instructorId", args.instructorId))
      .order("desc")
      .paginate(args.paginationOpts);

    const sessionsWithData = await Promise.all(
      page.page.map(async (session) => {
        const studentUser = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", session.studentId))
          .first();

        const sessionPack = session.sessionPackId
          ? await ctx.db.get(session.sessionPackId)
          : null;

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          status: session.status,
          notes: session.notes ?? null,
          recordingUrl: session.recordingUrl ?? null,
          completedAt: session.completedAt ?? null,
          canceledAt: session.canceledAt ?? null,
          studentEmail: studentUser?.email ?? null,
          remainingSessions: sessionPack?.remainingSessions ?? null,
          sessionPackId: session.sessionPackId,
        } as InstructorAllSession;
      })
    );

    return {
      ...page,
      page: sessionsWithData,
    };
  },
});

/** Returns upcoming scheduled sessions for the authenticated student, including the linked workspace ID. */
export const getUpcomingSessions = query({
  args: { studentId: v.string(), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user || user.subject !== args.studentId) {
      return [];
    }
    const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
    const now = Date.now();
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_studentId_status_scheduledAt", (q) =>
        q.eq("studentId", args.studentId)
          .eq("status", "scheduled")
      )
      .filter((q) => q.gt(q.field("scheduledAt"), now))
      .order("asc")
      .take(limit);

    const uniqueInstructorIds = [...new Set(sessions.map((session) => session.instructorId))];
    const workspaceByInstructorId = new Map<Id<"instructors">, Doc<"workspaces"> | null>();
    await Promise.all(
      uniqueInstructorIds.map(async (instructorId) => {
        // Greptile round-11 P2: use the loose helper so the
        // session's `workspaceId` still resolves to the
        // archived / ended workspace when the live one is
        // gone, preserving the calendar's "Open workspace"
        // deep link. New bookings still go through
        // `resolveActiveWorkspaceForPair` (strict).
        const workspace = await resolveSessionWorkspaceForPair(ctx, {
          instructorId,
          studentUserId: args.studentId,
        });
        workspaceByInstructorId.set(instructorId, workspace);
      })
    );

    return sessions.map((session) => ({
      ...session,
      workspaceId:
        session.workspaceId ??
        workspaceByInstructorId.get(session.instructorId)?._id ??
        null,
    }));
  },
});

/** Returns upcoming scheduled sessions for the authenticated student with instructor information and workspace ID. Used by student dashboard. */
export const getUpcomingSessionsWithInstructor = query({
  args: {
    studentId: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || identity.subject !== args.studentId) {
      throw new Error("Forbidden: cannot access another user's sessions");
    }

    const limit = args.limit ?? 5;
    const now = Date.now();

    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_studentId_status_scheduledAt", (q) =>
        q.eq("studentId", args.studentId)
          .eq("status", "scheduled")
      )
      .filter((q) => q.gt(q.field("scheduledAt"), now))
      .collect();

    const sortedSessions = sessions.sort((a, b) => a.scheduledAt - b.scheduledAt);
    const limitedSessions = sortedSessions.slice(0, limit);

    const uniqueInstructorIds = [...new Set(limitedSessions.map((session) => session.instructorId))];
    const workspaceByInstructorId = new Map<Id<"instructors">, Doc<"workspaces"> | null>();
    await Promise.all(
      uniqueInstructorIds.map(async (instructorId) => {
        // Greptile round-11 P2: see getUpcomingSessionsBasic
        // for rationale. Prefer the loose helper on read paths
        // so archived-session deep links still resolve.
        const workspace = await resolveSessionWorkspaceForPair(ctx, {
          instructorId,
          studentUserId: args.studentId,
        });
        workspaceByInstructorId.set(instructorId, workspace);
      })
    );

    const sessionsWithInstructor = await Promise.all(
      limitedSessions.map(async (session) => {
        const instructor = await ctx.db.get(session.instructorId);
        let instructorUser = null;
        if (instructor?.userId) {
          const userId = instructor.userId;
          const users = await ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();
          instructorUser = users;
        }

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          status: session.status,
          instructorId: session.instructorId,
          workspaceId:
            session.workspaceId ??
            workspaceByInstructorId.get(session.instructorId)?._id ??
            null,
          instructorUser: instructorUser ? {
            email: instructorUser.email,
          } : null,
        };
      })
    );

    return sessionsWithInstructor;
  },
});

/** Returns recent completed/canceled sessions for a student with instructor information. Used by student dashboard. */
export const getRecentSessionsWithInstructor = query({
  args: {
    studentId: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const limit = args.limit ?? 3;

    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_studentId", (q) => q.eq("studentId", args.studentId))
      .filter((q) =>
        q.or(
          q.eq(q.field("status"), "completed"),
          q.eq(q.field("status"), "canceled"),
          q.eq(q.field("status"), "no_show")
        )
      )
      .collect();

    const sortedSessions = sessions.sort((a, b) => {
      const aTime = a.completedAt || a.canceledAt || a._creationTime;
      const bTime = b.completedAt || b.canceledAt || b._creationTime;
      return bTime - aTime;
    });
    const limitedSessions = sortedSessions.slice(0, limit);

    const sessionsWithInstructor = await Promise.all(
      limitedSessions.map(async (session) => {
        const instructor = await ctx.db.get(session.instructorId);
        let instructorUser = null;
        if (instructor?.userId) {
          const userId = instructor.userId;
          const users = await ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first();
          instructorUser = users;
        }

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          completedAt: session.completedAt,
          canceledAt: session.canceledAt,
          status: session.status,
          instructorId: session.instructorId,
          instructorUser: instructorUser ? {
            email: instructorUser.email,
          } : null,
        };
      })
    );

    return sessionsWithInstructor;
  },
});

/** Returns all sessions for a student with instructor info and remaining sessions. Used by sessions page. */
export const getAllStudentSessionsWithInstructor = query({
  args: {
    studentId: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    if (identity.subject !== args.studentId) {
      throw new Error("Forbidden: cannot access another user's sessions");
    }

    const limit = args.limit ?? 50;

    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_studentId", (q) => q.eq("studentId", args.studentId))
      .collect();

    const sortedSessions = sessions.sort((a, b) => b.scheduledAt - a.scheduledAt);
    const limitedSessions = sortedSessions.slice(0, limit);

    const uniqueInstructorIds = [...new Set(limitedSessions.map((session) => session.instructorId))];
    const workspaceByInstructorId = new Map<Id<"instructors">, Doc<"workspaces"> | null>();
    await Promise.all(
      uniqueInstructorIds.map(async (instructorId) => {
        // Greptile round-11 P2: see getUpcomingSessionsBasic
        // for rationale. Prefer the loose helper on read paths
        // so archived-session deep links still resolve.
        const workspace = await resolveSessionWorkspaceForPair(ctx, {
          instructorId,
          studentUserId: args.studentId,
        });
        workspaceByInstructorId.set(instructorId, workspace);
      })
    );

    const sessionsWithData = await Promise.all(
      limitedSessions.map(async (session) => {
        const instructor = await ctx.db.get(session.instructorId);
        let instructorEmail: string | null = null;
        const instructorUserId = instructor?.userId;
        if (instructorUserId) {
          const users = await ctx.db
            .query("users")
            .withIndex("by_userId", (q) => q.eq("userId", instructorUserId))
            .first();
          instructorEmail = users?.email ?? null;
        }

        const sessionPack = session.sessionPackId
          ? await ctx.db.get(session.sessionPackId)
          : null;

        return {
          id: session._id,
          scheduledAt: session.scheduledAt,
          completedAt: session.completedAt,
          canceledAt: session.canceledAt,
          status: session.status,
          recordingUrl: session.recordingUrl ?? null,
          notes: session.notes ?? null,
          instructorEmail,
          packId: session.sessionPackId,
          workspaceId:
            session.workspaceId ??
            workspaceByInstructorId.get(session.instructorId)?._id ??
            null,
          remainingSessions: sessionPack?.remainingSessions ?? null,
          totalSessions: sessionPack?.totalSessions ?? null,
          expiresAt: sessionPack?.expiresAt ?? null,
        };
      })
    );

    return sessionsWithData;
  },
});

/** Returns a session matching a Google Calendar event ID. */
export const getSessionByCalendarEventId = query({
  args: { eventId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("sessions")
      .withIndex("by_googleCalendarEventId", (q) => q.eq("googleCalendarEventId", args.eventId))
      .first();
  },
});

/** Creates a new session with scheduled status. */
export const createSession = mutation({
  args: {
    instructorId: v.id("instructors"),
    studentId: v.string(),
    sessionPackId: v.id("sessionPacks"),
    scheduledAt: v.number(),
    recordingConsent: v.optional(v.boolean()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    const pack = await ctx.db.get(args.sessionPackId);
    if (
      !pack ||
      pack.deletedAt !== undefined ||
      pack.instructorId !== args.instructorId ||
      pack.userId !== args.studentId
    ) {
      throw new Error("Session pack does not match this session");
    }
    const instructor = await ctx.db.get(args.instructorId);
    if (
      identity.subject !== args.studentId &&
      instructor?.userId !== identity.subject
    ) {
      throw new Error("Forbidden");
    }
    // Server-side eligibility (D6 / plan B12). The booking form filters by
    // status and expiry, but the picker is not a security boundary: without
    // these checks a student could book past the pack size and the counter
    // would clamp at zero, silently handing out free sessions.
    if (pack.status !== "active") {
      throw new Error("This session pack is no longer active");
    }
    if (pack.remainingSessions <= 0) {
      throw new Error("No sessions remain on this pack");
    }

    const existingSessions = await ctx.db
      .query("sessions")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .collect();
    const scheduledCount = existingSessions.filter((s) => s.status === "scheduled").length;
    if (scheduledCount >= pack.remainingSessions) {
      throw new Error("All remaining sessions on this pack are already booked");
    }

    // Deliberately no `expiresAt` check: a pack with sessions left stays
    // bookable past its access date (D6 — sessions are not forfeited).

    const workspace = await resolveWorkspaceForNewSession(ctx, args);
    if (!workspace) {
      throw new Error("No active workspace matches this session pack");
    }

    // Scheduling counts as activity for the admin dormancy queue, so a student
    // who books but has not yet met does not look abandoned.
    await ctx.db.patch(pack._id, { lastSessionAt: Date.now() });
    // PR #4a: initialize both per-party consent fields to match the
    // booking-time default. Without this, the first party's modal
    // submission would see `otherParty ?? false` and flip the
    // combined value off — disabling recording before the second
    // party has even opened the modal.
    const initialConsent = args.recordingConsent ?? false;
    return await ctx.db.insert("sessions", {
      ...args,
      workspaceId: workspace._id,
      status: "scheduled",
      recordingConsent: initialConsent,
      instructorRecordingConsent: initialConsent,
      studentRecordingConsent: initialConsent,
    });
  },
});

/** Updates specified fields on an existing session. */
export const updateSession = mutation({
  args: {
    id: v.id("sessions"),
    scheduledAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    canceledAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("scheduled"), v.literal("completed"), v.literal("canceled"), v.literal("no_show"))),
    recordingConsent: v.optional(v.boolean()),
    googleCalendarEventId: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.id);
    if (!session) throw new Error("Session not found");

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const isStudent = session.studentId === identity.subject;
    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor = instructor?.userId === identity.subject;
    let isAdmin = false;
    if (!isStudent && !isInstructor) {
      isAdmin = await isAdminUser(ctx, identity.subject);
      if (!isAdmin) {
        throw new Error("Forbidden");
      }
    }
    const actorRole: AuditLogActorRole = isInstructor
      ? "instructor"
      : isStudent
        ? "student"
        : "admin";

    // Public updateSession can also change scheduledAt or cancel a session.
    // Enforce the same 12h cutoff/audit path as cancelSession/rescheduleSession
    // so those writes cannot bypass the server-side gate. Non-schedule/status
    // updates (notes, recording consent, completion) keep existing behavior.
    const requestedActions: SessionChangeAction[] = [];
    if (
      typeof args.scheduledAt === "number" &&
      args.scheduledAt !== session.scheduledAt
    ) {
      requestedActions.push("reschedule");
    }
    if (args.status === "canceled" && session.status !== "canceled") {
      requestedActions.push("cancel");
    }

    if (requestedActions.length > 0) {
      const now = Date.now();
      const decisions = requestedActions.map((action) => ({
        action,
        decision: evaluateSessionChangeCutoff({
          scheduledAt: session.scheduledAt,
          now,
          action,
        }),
      }));
      const blockedEntry = decisions.find((entry) => !entry.decision.allowed);
      if (blockedEntry) {
        const blocked = await applySessionChangeCutoffAudit(ctx, {
          actorId: identity.subject,
          actorRole,
          sessionId: args.id,
          action: blockedEntry.action,
          decision: blockedEntry.decision,
          extraMetadata: {
            via: "update_session",
            requestedStatus: args.status ?? null,
            requestedScheduledAt: args.scheduledAt ?? null,
          },
        });
        if (blocked) return blocked;
      }
      for (const entry of decisions) {
        await applySessionChangeCutoffAudit(ctx, {
          actorId: identity.subject,
          actorRole,
          sessionId: args.id,
          action: entry.action,
          decision: entry.decision,
          extraMetadata: {
            via: "update_session",
            requestedStatus: args.status ?? null,
            requestedScheduledAt: args.scheduledAt ?? null,
          },
        });
      }
    }

    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/**
 * Pack bookkeeping for a session that just became `completed`.
 *
 * Shared by `completeSession` and `updateSession` so the instructor route
 * (which sends `status: "completed"` through `updateSession`) cannot bypass
 * the balance, grace, and reminder behaviour. Callers guard on the previous
 * status so a duplicate completion cannot decrement twice.
 */
async function applySessionCompletion(
  ctx: MutationCtx,
  session: Doc<"sessions">
): Promise<void> {
  if (!session.sessionPackId) return;

  const now = Date.now();
  const pack = await ctx.db.get(session.sessionPackId);
  if (!pack || pack.status === "refunded") return;

  const newRemaining = Math.max(0, pack.remainingSessions - 1);

  await ctx.db.patch(pack._id, {
    remainingSessions: newRemaining,
    status: newRemaining === 0 ? "depleted" : pack.status,
    lastSessionAt: now,
  });

  if (newRemaining === 0) {
    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
      .first();
    if (seat && seat.status === "active") {
      await ctx.db.patch(seat._id, {
        status: "grace",
        gracePeriodEndsAt: now + 7 * 24 * 60 * 60 * 1000,
      });
      await createNotification(ctx, {
        userId: pack.userId,
        kind: "seat_grace",
        title: "Your pack is complete",
        body: "You have 7 days to renew before your seat is released.",
        href: "/dashboard",
        dedupeKey: `seat_grace:${pack._id}`,
      });
    }
  }

  if (newRemaining === 1 || newRemaining === 0) {
    await ctx.scheduler.runAfter(0, internal.sessions.handleRenewalReminder, {
      sessionPackId: pack._id,
      userId: pack.userId,
      kind: newRemaining === 1 ? "last_session" : "pack_complete",
      remainingSessions: newRemaining,
      gracePeriodEndsAt:
        newRemaining === 0 ? now + 7 * 24 * 60 * 60 * 1000 : undefined,
    });
  }
}

/** Marks a session as completed with a timestamp and optional recording/notes. */
export const completeSession = mutation({
  args: { 
    id: v.id("sessions"),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.id);
    if (!session) throw new Error("Session not found");

    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const isStudent = session.studentId === identity.subject;
    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor = instructor?.userId === identity.subject;
    if (!isStudent && !isInstructor) {
      if (!(await isAdminUser(ctx, identity.subject))) {
        throw new Error("Forbidden");
      }
    }

    const wasCompleted = session.status === "completed";
    const { id, ...updates } = args;
    const patch: Partial<Doc<"sessions">> = {
      status: "completed",
      completedAt: Date.now(),
      ...updates,
    };
    await ctx.db.patch(id, patch);

    // Completion used to patch the row and stop; the old action had no
    // caller, so packs never depleted and no renewal notice was sent.
    if (!wasCompleted) {
      await applySessionCompletion(ctx, session);
    }

    return await ctx.db.get(id);
  },
});

/**
 * Shared authoritative cutoff audit/blocked helper for cancel/reschedule.
 * The audit row is written before returning the blocked result (not thrown),
 * so the audit persists while no session mutation or notification is allowed.
 */
async function applySessionChangeCutoffAudit(
  ctx: MutationCtx,
  args: {
    actorId: string;
    actorRole?: AuditLogActorRole;
    sessionId: Id<"sessions">;
    action: SessionChangeAction;
    decision: ReturnType<typeof evaluateSessionChangeCutoff>;
    extraMetadata?: Record<string, unknown>;
  }
): Promise<SessionChangeCutoffBlockedResult | null> {
  const { decision } = args;
  const actorRole: AuditLogActorRole = args.actorRole ?? "instructor";
  if (!decision.allowed) {
    await writeAuditLog(ctx, {
      actorId: args.actorId,
      actorRole,
      action: `session_${args.action}_blocked`,
      targetType: "session",
      targetId: args.sessionId,
      details: decision.message,
      metadata: {
        action: args.action,
        allowed: false,
        code: decision.code,
        reason: "12h_cutoff",
        source: "mutation",
        scheduledAt: decision.scheduledAt,
        now: decision.now,
        cutoffAt: decision.cutoffAt,
        ...args.extraMetadata,
      },
    });
    return buildSessionChangeCutoffBlockedResult(decision);
  }

  await writeAuditLog(ctx, {
    actorId: args.actorId,
    actorRole,
    action: `session_${args.action}_allowed`,
    targetType: "session",
    targetId: args.sessionId,
    details: `Session ${args.action} allowed outside the 12-hour cutoff`,
    metadata: {
      action: args.action,
      allowed: true,
      source: "mutation",
      scheduledAt: decision.scheduledAt,
      now: decision.now,
      cutoffAt: decision.cutoffAt,
      ...args.extraMetadata,
    },
  });
  return null;
}

/**
 * Cancels a session by setting its status to canceled.
 * Huckleberry enforces the 12-hour free-change cutoff server-side before any
 * session patch: blocked requests persist an audit row and return a typed
 * blocked result (no patch/notification), while allowed requests keep the
 * existing behavior.
 */
export const cancelSession = mutation({
  args: { 
    id: v.id("sessions"),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.id);
    if (!session) {
      throw new Error("Session not found");
    }

    if (session.status !== "scheduled") {
      throw new Error("Only scheduled sessions can be canceled");
    }

    const instructor = await ctx.db.get(session.instructorId);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized");
    }
    if (!instructor || instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot cancel another instructor's session");
    }

    const decision = evaluateSessionChangeCutoff({
      scheduledAt: session.scheduledAt,
      now: Date.now(),
      action: "cancel",
    });
    const blocked = await applySessionChangeCutoffAudit(ctx, {
      actorId: identity.subject,
      sessionId: args.id,
      action: "cancel",
      decision,
      extraMetadata: {
        cancelReasonProvided: Boolean(args.reason),
      },
    });
    if (blocked) return blocked;

    const updates: Record<string, unknown> = {
      status: "canceled",
      canceledAt: decision.now,
    };
    if (args.reason) {
      updates.cancelReason = args.reason;
    }

    await ctx.db.patch(args.id, updates);

    return await ctx.db.get(args.id);
  },
});

/**
 * Reschedules a session to a new time.
 * Huckleberry enforces the 12-hour free-change cutoff server-side before any
 * session patch; blocked requests persist an audit row and return a typed
 * blocked result (no patch/notification).
 */
export const rescheduleSession = mutation({
  args: {
    id: v.id("sessions"),
    newScheduledAt: v.number(),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.id);
    if (!session) {
      throw new Error("Session not found");
    }

    if (session.status !== "scheduled") {
      throw new Error("Only scheduled sessions can be rescheduled");
    }

    const instructor = await ctx.db.get(session.instructorId);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized");
    }
    if (!instructor || instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot reschedule another instructor's session");
    }

    const decision = evaluateSessionChangeCutoff({
      scheduledAt: session.scheduledAt,
      now: Date.now(),
      action: "reschedule",
    });
    const blocked = await applySessionChangeCutoffAudit(ctx, {
      actorId: identity.subject,
      sessionId: args.id,
      action: "reschedule",
      decision,
      extraMetadata: {
        previousScheduledAt: session.scheduledAt,
        newScheduledAt: args.newScheduledAt,
      },
    });
    if (blocked) return blocked;

    await ctx.db.patch(args.id, {
      scheduledAt: args.newScheduledAt,
    });

    return await ctx.db.get(args.id);
  },
});

/** Updates session notes. */
export const updateSessionNotes = mutation({
  args: {
    id: v.id("sessions"),
    notes: v.string(),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.id);
    if (!session) {
      throw new Error("Session not found");
    }
    
    const instructor = await ctx.db.get(session.instructorId);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new Error("Unauthorized");
    }
    if (!instructor || instructor.userId !== identity.subject) {
      throw new Error("Forbidden: cannot update another instructor's session");
    }

    await ctx.db.patch(args.id, {
      notes: args.notes,
    });
    return await ctx.db.get(args.id);
  },
});

/** Soft-deletes a session by setting its deletedAt timestamp. */
export const deleteSession = internalMutation({
  args: { id: v.id("sessions") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

export const migrateSession = internalMutation({
  args: {
    id: v.string(),
    instructorId: v.id("instructors"),
    studentId: v.string(),
    sessionPackId: v.id("sessionPacks"),
    scheduledAt: v.number(),
    completedAt: v.optional(v.number()),
    canceledAt: v.optional(v.number()),
    status: v.optional(v.union(v.literal("scheduled"), v.literal("completed"), v.literal("canceled"), v.literal("no_show"))),
    recordingConsent: v.optional(v.boolean()),
    recordingUrl: v.optional(v.string()),
    recordingExpiresAt: v.optional(v.number()),
    googleCalendarEventId: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const workspace = await resolveSessionWorkspace(ctx, {
      instructorId: args.instructorId,
      studentId: args.studentId,
      sessionPackId: args.sessionPackId,
      workspaceId: undefined,
    });
    if (!workspace) {
      throw new Error("No unambiguous workspace matches this session");
    }
    const existingByCalendarEvent = args.googleCalendarEventId
      ? await ctx.db
          .query("sessions")
          .withIndex("by_googleCalendarEventId", (q) => q.eq("googleCalendarEventId", args.googleCalendarEventId!))
          .first()
      : null;

    if (existingByCalendarEvent) {
      if (
        existingByCalendarEvent.instructorId !== args.instructorId ||
        existingByCalendarEvent.studentId !== args.studentId ||
        existingByCalendarEvent.sessionPackId !== args.sessionPackId
      ) {
        throw new Error("Existing calendar session does not match import data");
      }
      const updates: Record<string, unknown> = {};
      if (args.status) updates.status = args.status;
      if (args.completedAt) updates.completedAt = args.completedAt;
      if (args.canceledAt) updates.canceledAt = args.canceledAt;
      if (args.notes) updates.notes = args.notes;
      if (args.recordingUrl) updates.recordingUrl = args.recordingUrl;
      if (existingByCalendarEvent.workspaceId === undefined) {
        updates.workspaceId = workspace._id;
      }
      if (existingByCalendarEvent.legacyId === undefined) {
        updates.legacyId = args.id;
      }
      if (
        args.recordingUrl &&
        existingByCalendarEvent.hasRecordingArtifact !== true
      ) {
        updates.hasRecordingArtifact = true;
      }
      if (args.recordingConsent !== undefined) updates.recordingConsent = args.recordingConsent;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existingByCalendarEvent._id, updates);
      }
      return { action: "updated", id: existingByCalendarEvent._id };
    }

    const insertResult = await ctx.db.insert("sessions", {
      instructorId: args.instructorId,
      studentId: args.studentId,
      sessionPackId: args.sessionPackId,
      workspaceId: workspace._id,
      scheduledAt: args.scheduledAt,
      completedAt: args.completedAt ?? undefined,
      canceledAt: args.canceledAt ?? undefined,
      status: args.status ?? "scheduled",
      recordingConsent: args.recordingConsent ?? false,
      // PR #4a: initialize per-party consent to match the historical
      // combined value. Migrated sessions are by definition not going
      // through the consent modal — their state is fixed at migration
      // time.
      instructorRecordingConsent: args.recordingConsent ?? false,
      studentRecordingConsent: args.recordingConsent ?? false,
      recordingUrl: args.recordingUrl ?? undefined,
      hasRecordingArtifact: args.recordingUrl ? true : undefined,
      recordingExpiresAt: args.recordingExpiresAt ?? undefined,
      googleCalendarEventId: args.googleCalendarEventId ?? undefined,
      notes: args.notes ?? undefined,
      legacyId: args.id,
    });

    return { action: "inserted", id: insertResult };
  },
});

export const resolveLegacySessionDependencies = internalQuery({
  args: {
    instructorUserId: v.string(),
    sessionPackLegacyId: v.string(),
  },
  returns: v.object({
    instructorId: v.union(v.id("instructors"), v.null()),
    sessionPackId: v.union(v.id("sessionPacks"), v.null()),
  }),
  handler: async (ctx, args) => {
    const [instructor, sessionPack] = await Promise.all([
      ctx.db
        .query("instructors")
        .withIndex("by_userId", (q) => q.eq("userId", args.instructorUserId))
        .unique(),
      ctx.db
        .query("sessionPacks")
        .withIndex("by_legacyId", (q) =>
          q.eq("legacyId", args.sessionPackLegacyId)
        )
        .unique(),
    ]);
    return {
      instructorId: instructor?._id ?? null,
      sessionPackId: sessionPack?._id ?? null,
    };
  },
});

export const handleRenewalReminder = internalAction({
  args: {
    sessionPackId: v.string(),
    userId: v.string(),
    kind: v.union(v.literal("last_session"), v.literal("pack_complete")),
    remainingSessions: v.number(),
    gracePeriodEndsAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { sessionPackId, userId, kind, remainingSessions, gracePeriodEndsAt } = args;

    // Resolve the instructor's public slug so the CTA lands on a checkout for
    // this mentorship. The previous CTA pointed at `/instructors`, a generic
    // list, which is not a renewal path.
    let renewalPath: string | undefined;
    try {
      const pack = await ctx.runQuery(internal.sessions.getSessionPackByIdInternal, {
        sessionPackId: sessionPackId as Id<"sessionPacks">,
      });
      if (pack) {
        const instructor = await ctx.runQuery(internal.instructors.getInstructorByIdInternal, {
          instructorId: pack.instructorId,
        });
        if (instructor?.slug) {
          renewalPath = `/checkout?instructor=${encodeURIComponent(instructor.slug)}&renew=1`;
        }
      }
    } catch (error) {
      // The reminder is still worth sending without a deep link.
      console.error("Failed to resolve renewal path for reminder:", error);
    }

    if (kind === "last_session") {
      await ctx.runAction(internal.notifications.handleNotificationSend, {
        payload: {
          type: "renewal_reminder",
          userId,
          sessionPackId,
          renewalPath,
          message: `You have ${remainingSessions} session remaining. Renew now to keep your mentorship going.`,
        },
      });
    } else {
      const graceDate = gracePeriodEndsAt
        ? new Date(gracePeriodEndsAt).toLocaleString("en-US", { timeZone: "UTC" })
        : "in 7 days";

      await ctx.runAction(internal.notifications.handleNotificationSend, {
        payload: {
          type: "final_renewal_reminder",
          userId,
          sessionPackId,
          renewalPath,
          message: `Your pack is complete. Renew within 7 days to keep your seat. Grace period ends: ${graceDate}`,
          gracePeriodEndsAt,
        },
      });
    }

    return {
      success: true,
      sessionPackId,
      userId,
      kind,
      remainingSessions,
    };
  },
});

export const getSessionByIdInternal = internalQuery({
  args: { sessionId: v.string() },
  handler: async (ctx, args) => {
    try {
      return await ctx.db.get(args.sessionId as Id<"sessions">);
    } catch {
      return null;
    }
  },
});

export const getSessionPackByIdInternal = internalQuery({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.sessionPackId);
  },
});

export const getCompletedSessionCountInternal = internalQuery({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .collect();
    return sessions.filter(s => s.status === "completed").length;
  },
});

export const decrementRemainingSessions = internalMutation({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const pack = await ctx.db.get(args.sessionPackId);
    if (!pack) {
      return null;
    }

    const newRemaining = Math.max(0, pack.remainingSessions - 1);
    const newStatus = newRemaining === 0 ? "depleted" : pack.status;

    await ctx.db.patch(args.sessionPackId, {
      remainingSessions: newRemaining,
      status: newStatus,
    });

    return await ctx.db.get(args.sessionPackId);
  },
});

export const updateSeatReservationStatusInternal = internalMutation({
  args: {
    sessionPackId: v.id("sessionPacks"),
    status: v.union(v.literal("active"), v.literal("grace"), v.literal("released")),
    gracePeriodEndsAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const seat = await ctx.db
      .query("seatReservations")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .first();

    if (!seat) {
      return null;
    }

    const updates: Record<string, unknown> = { status: args.status };
    if (args.gracePeriodEndsAt !== undefined) {
      updates.gracePeriodEndsAt = args.gracePeriodEndsAt;
    }

    await ctx.db.patch(seat._id, updates);
    return await ctx.db.get(seat._id);
  },
});

export const updateSessionPackStatusInternal = internalMutation({
  args: {
    sessionPackId: v.id("sessionPacks"),
    status: v.union(v.literal("active"), v.literal("depleted"), v.literal("expired"), v.literal("refunded")),
    remainingSessions: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const updates: Record<string, unknown> = { status: args.status };
    if (args.remainingSessions !== undefined) {
      updates.remainingSessions = args.remainingSessions;
    }

    await ctx.db.patch(args.sessionPackId, updates);
    return await ctx.db.get(args.sessionPackId);
  },
});

export const listExpiredPacks = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const packs = await ctx.db
      .query("sessionPacks")
      .withIndex("by_status", (q) => q.eq("status", "depleted"))
      .collect();

    const expiredPacks = packs.filter(p =>
      p.expiresAt && p.expiresAt <= now
    );

    const expiredWithDepletedStatus = await ctx.db
      .query("sessionPacks")
      .withIndex("by_status", (q) => q.eq("status", "expired"))
      .collect();

    // Never release a seat for a pack that still has sessions: those are
    // paid-for and may be resumed (D6). Only fully-used packs end here.
    return [...expiredPacks, ...expiredWithDepletedStatus]
      .filter((pack) => pack.remainingSessions === 0)
      .map(pack => ({
      packId: pack._id,
      userId: pack.userId,
      instructorId: pack.instructorId,
      status: pack.status,
      expiresAt: pack.expiresAt,
    }));
  },
});

export const listExpiredGraceSeats = internalQuery({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const seats = await ctx.db
      .query("seatReservations")
      .withIndex("by_status", (q) => q.eq("status", "grace"))
      .collect();

    return seats
      .filter(seat => seat.gracePeriodEndsAt && seat.gracePeriodEndsAt <= now)
      .map(seat => ({
        seatId: seat._id,
        sessionPackId: seat.sessionPackId,
        userId: seat.userId,
        instructorId: seat.instructorId,
        gracePeriodEndsAt: seat.gracePeriodEndsAt,
      }));
  },
});

export const checkScheduledSessionsForPack = internalQuery({
  args: { sessionPackId: v.id("sessionPacks") },
  handler: async (ctx, args) => {
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", args.sessionPackId))
      .collect();

    const hasScheduled = sessions.some(s => s.status === "scheduled");
    return { hasScheduledSessions: hasScheduled };
  },
});

export const handleSessionCompleted = internalAction({
  args: {
    sessionId: v.string(),
    sessionPackId: v.string(),
    userId: v.string(),
  },
  handler: async (ctx, args): Promise<{
    success: boolean;
    sessionId: string;
    sessionPackId: string;
    remainingSessions: number;
    completedCount: number;
  }> => {
    const { sessionId, sessionPackId, userId } = args;

    const sessionDoc: Doc<"sessions"> | null = await ctx.runQuery(internal.sessions.getSessionByIdInternal, {
      sessionId,
    });

    if (!sessionDoc) {
      throw new Error(`Session ${sessionId} not found`);
    }

    if (sessionDoc.status !== "completed") {
      throw new Error(`Session ${sessionId} is not completed`);
    }

    const pack: Doc<"sessionPacks"> | null = await ctx.runQuery(internal.sessions.getSessionPackByIdInternal, {
      sessionPackId: sessionPackId as Id<"sessionPacks">,
    });

    if (!pack) {
      throw new Error(`Session pack ${sessionPackId} not found`);
    }

    const updatedPack: Doc<"sessionPacks"> | null = await ctx.runMutation(internal.sessions.decrementRemainingSessions, {
      sessionPackId: pack._id,
    });

    const completedCount: number = await ctx.runQuery(internal.sessions.getCompletedSessionCountInternal, {
      sessionPackId: pack._id,
    });

    if (updatedPack && updatedPack.remainingSessions === 0) {
      const gracePeriodEndsAt = Date.now() + (7 * 24 * 60 * 60 * 1000);

      await ctx.runMutation(internal.sessions.updateSeatReservationStatusInternal, {
        sessionPackId: pack._id,
        status: "grace",
        gracePeriodEndsAt,
      });

      await ctx.runMutation(internal.sessions.updateSessionPackStatusInternal, {
        sessionPackId: pack._id,
        status: "depleted",
        remainingSessions: 0,
      });
    }

    // Drive reminders from the pack's remaining sessions, not from a
    // hardcoded session number. The previous checks (`completedCount === 3`
    // and `=== 4`) only worked for a four-session pack: a 2-, 5-, or 8-session
    // pack either never notified or notified at the wrong point.
    const remainingAfterCompletion = updatedPack?.remainingSessions ?? 0;
    if (remainingAfterCompletion === 1) {
      await ctx.runAction(internal.sessions.handleRenewalReminder, {
        sessionPackId,
        userId,
        kind: "last_session",
        remainingSessions: 1,
      });
    } else if (remainingAfterCompletion === 0) {
      const gracePeriodEndsAt = Date.now() + (7 * 24 * 60 * 60 * 1000);
      await ctx.runAction(internal.sessions.handleRenewalReminder, {
        sessionPackId,
        userId,
        kind: "pack_complete",
        remainingSessions: 0,
        gracePeriodEndsAt,
      });
    }

    return {
      success: true,
      sessionId,
      sessionPackId,
      remainingSessions: updatedPack?.remainingSessions ?? 0,
      completedCount,
    };
  },
});

export const checkSeatExpiration = internalAction({
  args: {},
  handler: async (ctx) => {
    type ExpiredPack = {
      packId: Id<"sessionPacks">;
      userId: string;
      instructorId: string | null;
      status: string;
      expiresAt: number | undefined;
    };
    type ExpiredGraceSeat = {
      seatId: Id<"seatReservations">;
      sessionPackId: Id<"sessionPacks">;
      userId: string;
      instructorId: string | null;
      gracePeriodEndsAt: number | undefined;
    };
    const expiredPacks: ExpiredPack[] = await ctx.runQuery(internal.sessions.listExpiredPacks, {});

    let releasedCount = 0;
    for (const pack of expiredPacks) {
      const { hasScheduledSessions } = await ctx.runQuery(
        internal.sessions.checkScheduledSessionsForPack,
        { sessionPackId: pack.packId }
      );

      if (!hasScheduledSessions) {
        const seat = await ctx.runQuery(
          internal.seatReservations.getSeatBySessionPackId,
          { sessionPackId: pack.packId }
        );

        if (seat) {
          // A pack that just depleted starts seven days of grace. If its
          // `expiresAt` is already in the past, this sweep would otherwise
          // release the seat within the hour despite the promise.
          if (
            seat.status === "grace" &&
            typeof seat.gracePeriodEndsAt === "number" &&
            seat.gracePeriodEndsAt > Date.now()
          ) {
            continue;
          }

          try {
            await ctx.runMutation(internal.seatReservations.releaseSeatById, {
              seatId: seat._id,
            });
            // Expiry is not a refund. The old value corrupted revenue
            // reporting and any logic that treats `refunded` as a money event.
            await ctx.runMutation(internal.sessions.updateSessionPackStatusInternal, {
              sessionPackId: pack.packId,
              status: "expired",
            });
            releasedCount++;
          } catch (error) {
            console.error(`Failed to process expired pack ${pack.packId}:`, error);
          }
        }
      }
    }

    const expiredGraceSeats: ExpiredGraceSeat[] = await ctx.runQuery(internal.sessions.listExpiredGraceSeats, {});

    for (const seat of expiredGraceSeats) {
      await ctx.runMutation(internal.seatReservations.releaseSeatById, {
        seatId: seat.seatId,
      });
    }

    return {
      success: true,
      expiredPacksChecked: expiredPacks.length,
      expiredGraceSeatsReleased: expiredGraceSeats.length,
      seatsReleasedFromExpiredPacks: releasedCount,
    };
  },
});

/**
 * Attaches Daily.co recording metadata to the session matched by room name.
 * Invoked by `attachRecordingFromDailyWebhookAction` (defined in
 * convex/dailyRecordingActions.ts) after HMAC verification inside the
 * Convex action layer.
 *
 * Idempotent: if a recording has already been attached for the matched
 * session, the existing fields are preserved. Daily occasionally re-fires
 * the recording-ready event for the same room (retry, redelivery); without
 * this guard the first recorded call would be silently overwritten by a
 * later delivery, surfacing the wrong playback item in PR #4's Notes tab.
 *
 * PR #7 MIGRATE phase removed the legacy "more than one session shares
 * this `videoRoomName`" throw guard. Drift is now caught at write time by
 * `setVideoRoom` (`convex/sessions.ts:1278-1296`, merged in PR #611) and
 * verified on demand by `audit/videoRoomNameAudit:auditVideoRoomNames`
 * (`convex/audit/videoRoomNameAudit.ts`). If `matches.length > 1` appears
 * here in the future, re-run the audit query to surface the drift instead
 * of patching the wrong row.
 *
 * Stored as `internalMutation` so the public action layer controls access;
 * the internal mutation is not callable from the Next.js route layer
 * directly. PR #2 will set `callEndedAt` at the actual call-end moment
 * via POST /api/video/end/[sessionId]; this mutation only sets it if
 * the end endpoint hasn't already written it, so the Daily processing
 * delay (1–5 min after hangup) doesn't inflate call-duration metrics.
 */
export const attachRecordingFromDailyWebhook = internalMutation({
  args: {
    roomName: v.string(),
    recordingS3Key: v.string(),
    durationSeconds: v.optional(v.number()),
    recordingId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions"> | null; alreadyAttached: boolean }> => {
    const matches = await ctx.db
      .query("sessions")
      .withIndex("by_videoRoomName", (q) =>
        q.eq("videoRoomName", args.roomName)
      )
      .collect();
    if (matches.length === 0) {
      return { sessionId: null, alreadyAttached: false };
    }
    // PR #7 MIGRATE phase: removed the legacy `if (matches.length > 1)
    // throw` guard. Safety case rests on three layers:
    //   1. Write-time uniqueness enforced by `setVideoRoom` (PR #611,
    //      `convex/sessions.ts:1278-1296`).
    //   2. Initial audit confirmed zero drift on 2026-07-08
    //      (totalSessions=2, sessionsWithVideoRoomName=0).
    //   3. Continuous re-verification via the internal audit query
    //      `internal.audit.videoRoomNameAudit.auditVideoRoomNames`
    //      (see `convex/audit/videoRoomNameAudit.ts`). Re-run before
    //      any future migration that touches `sessions.videoRoomName`.
    // If drift reappears from an out-of-band source (dashboard edit,
    // legacy mutation), `matches[0]` below silently picks the first
    // match by `_id` index order — investigate immediately rather
    // than letting the patch land on the wrong row.
    const session = matches[0];

    // Idempotency: if the transfer has already reached a terminal
    // state (`ready` or `failed`), do NOT re-trigger. The webhook
    // can re-fire from Daily on transient retry; the Trigger.dev
    // idempotency key plus this guard together prevent double
    // uploads. A row stuck in `pending`/`uploading` after the
    // previous attempt dropped (Trigger task killed, Convex outage)
    // is intentionally NOT treated as already-handled so the
    // webhook handler re-triggers the transfer — a fresh run with
    // a new idempotency key derived from the latest `recordingId`
    // + attempt counter is safe.
    if (session.recordingTransferStatus === "ready") {
      return { sessionId: session._id, alreadyAttached: true };
    }
    if (session.recordingTransferStatus === "failed") {
      return { sessionId: session._id, alreadyAttached: true };
    }
    if (
      (session.recordingTransferStatus === "pending" ||
        session.recordingTransferStatus === "uploading") &&
      session.recordingId !== undefined &&
      args.recordingId !== undefined &&
      session.recordingId !== args.recordingId
    ) {
      // The data model exposes one recording per session. Keep the first
      // segment authoritative instead of orphaning a losing B2 upload.
      return { sessionId: session._id, alreadyAttached: true };
    }

    const patch: Partial<Doc<"sessions">> = {
      recordingTransferStatus: "pending",
      hasRecordingArtifact: true,
      recordingTransferUpdatedAt: Date.now(),
      recordingDailyS3Key: args.recordingS3Key,
    };
    if (session.callEndedAt === undefined) {
      patch.callEndedAt = Date.now();
    }
    if (args.durationSeconds !== undefined) {
      patch.recordingDurationSeconds = args.durationSeconds;
    }
    if (args.recordingId !== undefined) {
      patch.recordingId = args.recordingId;
    }
    await ctx.db.patch(session._id, patch);
    return { sessionId: session._id, alreadyAttached: false };
  },
});

/**
 * Sets `sessions.recordingUrl` to the B2 key produced by the
 * transfer task and marks the transfer `ready`. Called by
 * `src/trigger/recording-transfer.ts` via the Convex HTTP endpoint
 * `/recording-transfer/attach-from-b2` once the PutObjectCommand
 * to Backblaze B2 succeeds.
 *
 * Idempotent on `recordingTransferStatus === "ready"` so an
 * accidental duplicate callback (Trigger retry + Convex mutation
 * succeeded twice) cannot overwrite a real B2 key with another
 * real B2 key. We do NOT gate on `recordingUrl` because the row
 * is allowed to be in a transient state (e.g., a stale transfer
 * completing after a manual retry has already succeeded) and we
 * want the latest B2 key to win in that race.
 *
 * `b2Key` is the canonical S3-style key the storage package
 * presigns against (`recordings/{sessionId}/{recordingId}.mp4`). The
 * /api/video/recording/[sessionId] route reads `recordingUrl` and
 * passes it to `getStreamUrl` / `getDownloadUrlWithContentDisposition`
 * unchanged.
 *
 * Security: this is `internalMutation` and is only reachable
 * through the HTTP endpoint, which validates
 * `CONVEX_TRIGGER_CALLBACK_SECRET` (see `convex/http.ts`). The
 * endpoint also clamps `b2Key` to the `recordings/` prefix so an
 * attacker who somehow obtained the callback secret could not
 * write an arbitrary B2 key for any session.
 */
export const attachRecordingFromB2Upload = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    b2Key: v.string(),
    durationSeconds: v.optional(v.number()),
    recordingId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions">; updated: boolean }> => {
    if (!args.b2Key.startsWith("recordings/")) {
      throw new Error("b2Key must start with 'recordings/'");
    }
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    if (session.deletedAt !== undefined) {
      throw new Error("Session not found");
    }
    if (session.recordingTransferStatus === "ready") {
      return { sessionId: session._id, updated: false };
    }
    // R12: stamp the retention deadline. Read the env value at
    // mutation-evaluation time (not module load) so deploys can
    // tune retention without a code change. Defaults to
    // `DEFAULT_RECORDING_RETENTION_DAYS` (30) in
    // `convex/recordingRetention.ts`. We DO NOT overwrite an
    // existing `recordingExpiresAt` — if a previous attach left
    // one (shouldn't happen because the early-return above
    // short-circuits when status is `ready`, but defence in
    // depth), keep it so cleanup timing stays deterministic.
    const retentionDays =
      Number(process.env.RECORDING_RETENTION_DAYS) > 0
        ? Number(process.env.RECORDING_RETENTION_DAYS)
        : undefined;
    const recordingExpiresAt =
      session.recordingExpiresAt ??
      Date.now() +
        (retentionDays ?? DEFAULT_RECORDING_RETENTION_DAYS) *
          24 *
          60 *
          60 *
          1000;
    const patch: Partial<Doc<"sessions">> = {
      recordingUrl: args.b2Key,
      hasRecordingArtifact: true,
      recordingTransferStatus: "ready",
      recordingTransferUpdatedAt: Date.now(),
      recordingTransferError: undefined,
      recordingExpiresAt,
      // The B2 copy is now the source of truth, but the Daily
      // source has not been deleted yet — the transfer task does
      // that next and reports back via the mark-daily-cleanup-*
      // callbacks. Tracking it separately from the transfer status
      // is what makes a failed Daily delete visible without
      // misreporting the (playable) B2 recording as failed.
      // Stamping `UpdatedAt` here lets the drift monitor tell a
      // fresh "pending" apart from one stuck after a crash.
      recordingDailyCleanupStatus: "pending",
      recordingDailyCleanupError: undefined,
      recordingDailyCleanupUpdatedAt: Date.now(),
    };
    if (args.durationSeconds !== undefined) {
      patch.recordingDurationSeconds = args.durationSeconds;
    }
    if (args.recordingId !== undefined) {
      patch.recordingId = args.recordingId;
    }
    await ctx.db.patch(session._id, patch);
    // PR recording-ready-notifications (PR #1): chain the visibility
    // gate. We schedule it via runAfter(0) so the patch above commits
    // before the action runs — the visibility gate reads the session
    // row and we want it to see the post-patch `recordingTransferStatus
    // === "ready"` state.
    //
    // recipientUserId is the workspace owner (the student). The
    // visibility gate rejects rows where the resolved workspace's
    // `ownerId` doesn't match this user, so passing `session.studentId`
    // directly is correct.
    //
    // Idempotent: the Trigger task uses
    // `notify-recording-ready:{sessionId}:{recipientUserId}` as its
    // idempotency key, so a re-delivery from the B2-callback chain
    // (which `attachRecordingFromB2Upload` is reached from) will reuse
    // the existing Trigger run id rather than creating a duplicate.
    if (session.studentId) {
      await ctx.scheduler.runAfter(
        0,
        internal.recordingReadyNotifications.chainNotifyRecordingReady,
        {
          sessionId: session._id,
          recipientUserId: session.studentId,
        }
      );
    }
    return { sessionId: session._id, updated: true };
  },
});

/**
 * Marks a transfer as mid-attempt — called by the Trigger.dev task
 * between retries so the UI pill flips from "Pending" to "Processing
 * (attempt N/5)" and operators can see progress vs. a stuck row.
 *
 * Increments `recordingTransferAttempts` so the drift monitor
 * (`convex/audit/recordingTransferAudit.ts`) can surface rows
 * with an attempt counter that matches the task's configured
 * `maxAttempts` and no terminal status.
 *
 * This is an internal mutation: it is reachable only via the
 * `/recording-transfer/mark-retrying` HTTP endpoint (which
 * verifies `X-Trigger-Callback-Secret` + `CONVEX_HTTP_KEY`).
 * No public mutation exists — Greptile review flagged a prior
 * `markRecordingTransferRetryingPublic` wrapper as an auth
 * bypass; the Next.js retry route now POSTs to the HTTP endpoint
 * directly using `CONVEX_TRIGGER_CALLBACK_SECRET` instead.
 */
export const markRecordingTransferRetrying = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    attemptNumber: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions"> }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    await ctx.db.patch(session._id, {
      recordingTransferStatus: "uploading",
      hasRecordingArtifact: true,
      recordingTransferAttempts: args.attemptNumber,
      recordingTransferUpdatedAt: Date.now(),
    });
    return { sessionId: session._id };
  },
});

/**
 * Marks a transfer as permanently failed. Called from the
 * Trigger.dev task's `catchError` hook after `maxAttempts` is
 * exhausted, or from the manual retry endpoint when a Daily
 * 404 (`getDailyRecordingAccessLink` returned `null`) means the
 * source recording has been purged and we cannot re-fetch it.
 *
 * Stores the error message verbatim in `recordingTransferError`
 * so the UI can render a "Recording unavailable, retry?" affordance
 * with a sensible tooltip explaining the most common cause.
 */
export const markRecordingTransferFailed = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    errorMessage: v.string(),
    attempts: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions"> }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    await ctx.db.patch(session._id, {
      recordingTransferStatus: "failed",
      hasRecordingArtifact: true,
      recordingTransferUpdatedAt: Date.now(),
      recordingTransferError: args.errorMessage,
      recordingTransferAttempts: args.attempts,
    });
    return { sessionId: session._id };
  },
});

/**
 * Guarded variant of `markRecordingTransferFailed` for the manual-sync
 * route's compensating callback.
 *
 * `tasks.trigger` can throw even when the job was queued (lost
 * response). The task may then finish and flip the row to `ready`
 * before the compensating callback lands. Marking blindly would
 * regress a completed transfer to `failed` and leave `recordingUrl`
 * set, which the retry route refuses to recover.
 *
 * Only a row that is still `pending` (the action sets that before the
 * route triggers) and has no B2 key is eligible.
 */
export const markRecordingTransferFailedIfPending = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    errorMessage: v.string(),
    attempts: v.number(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions">; ignored: boolean }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    if (
      session.recordingTransferStatus !== "pending" ||
      session.recordingUrl !== undefined
    ) {
      return { sessionId: session._id, ignored: true };
    }
    await ctx.db.patch(session._id, {
      recordingTransferStatus: "failed",
      hasRecordingArtifact: true,
      recordingTransferUpdatedAt: Date.now(),
      recordingTransferError: args.errorMessage,
      recordingTransferAttempts: args.attempts,
    });
    return { sessionId: session._id, ignored: false };
  },
});

/**
 * Daily-side cleanup outcomes, tracked separately from the transfer
 * status. Called by the Trigger.dev transfer task (and its
 * delete-only re-run) via the `/recording-transfer/mark-daily-cleanup-*`
 * HTTP endpoints, after the B2 copy has been verified.
 *
 * Deliberately does NOT touch `recordingTransferStatus` or
 * `recordingUrl`: a failed Daily delete leaves the B2 recording
 * playable, so flipping the transfer to "failed" would hide a good
 * recording behind a retry affordance, and clearing the URL would
 * lose the only pointer to the B2 object. The delete-only endpoint
 * finds "failed" (and legacy `undefined`) rows and re-runs just the
 * Daily delete against the already-verified B2 key.
 *
 * `recordingDailyCleanupAttempts` is a monotonic count of cleanup
 * RUNS started, not individual Daily DELETE calls. The delete-only
 * route increments it through `markRecordingDailyCleanupRetrying`
 * before triggering, and derives its idempotency key from the
 * returned value. That ordering matters: Trigger.dev stores
 * idempotency keys for 30 days, so a key derived from a counter
 * that only advances on failure would silently resolve later
 * clicks to the original run (see the delete-daily route).
 */
export const markRecordingDailyCleanupRetrying = internalMutation({
  args: {
    sessionId: v.id("sessions"),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    sessionId: Id<"sessions">;
    attempts: number;
    alreadyDone: boolean;
  }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    // A concurrent run may have finished between the route's read
    // and this claim. Reopening the row would erase `done`, and a
    // later trigger failure would then be recorded as `failed` even
    // though the Daily copy is gone. Tell the caller to skip.
    if (session.recordingDailyCleanupStatus === "done") {
      return {
        sessionId: session._id,
        attempts: session.recordingDailyCleanupAttempts ?? 0,
        alreadyDone: true,
      };
    }
    const attempts = (session.recordingDailyCleanupAttempts ?? 0) + 1;
    await ctx.db.patch(session._id, {
      recordingDailyCleanupStatus: "pending",
      recordingDailyCleanupError: undefined,
      recordingDailyCleanupAttempts: attempts,
      recordingDailyCleanupUpdatedAt: Date.now(),
    });
    return { sessionId: session._id, attempts, alreadyDone: false };
  },
});

export const markRecordingDailyCleanupDone = internalMutation({
  args: {
    sessionId: v.id("sessions"),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions">; alreadyDone: boolean }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    if (session.recordingDailyCleanupStatus === "done") {
      return { sessionId: session._id, alreadyDone: true };
    }
    await ctx.db.patch(session._id, {
      recordingDailyCleanupStatus: "done",
      recordingDailyCleanupError: undefined,
      recordingDailyCleanupUpdatedAt: Date.now(),
    });
    return { sessionId: session._id, alreadyDone: false };
  },
});

export const markRecordingDailyCleanupFailed = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    errorMessage: v.string(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions">; ignored: boolean }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    // A concurrent run may have deleted the Daily copy and marked
    // the row "done" after this run started failing. Never regress
    // a completed cleanup to "failed": the Daily source is gone, so
    // the failure is stale and the error must not be surfaced.
    if (session.recordingDailyCleanupStatus === "done") {
      return { sessionId: session._id, ignored: true };
    }
    await ctx.db.patch(session._id, {
      recordingDailyCleanupStatus: "failed",
      recordingDailyCleanupError: args.errorMessage,
      recordingDailyCleanupUpdatedAt: Date.now(),
    });
    return { sessionId: session._id, ignored: false };
  },
});

/**
 * PR recording-ready-notifications (PR #1): the visibility-gate predicate.
 *
 * Returns whether a given session's recording would actually surface in
 * the workspace owner's (`recipientUserId`) `getCallRecordingsForWorkspace`
 * result. This is the gate the `notify-recording-ready` Trigger task uses
 * to decide whether it's safe to flip a `recordingReadyNotifications` row
 * to `ready_to_send`.
 *
 * Mirrors the predicate at `getCallRecordingsForWorkspace` (this file,
 * line ~1955):
 *   1. session is not soft-deleted,
 *   2. session has a recording URL or transfer status set
 *      (the legacy pre-PR #video-recording-to-b2 path can leave one but
 *      not the other; either is enough for the row to be queryable),
 *   3. `resolveSessionWorkspace` produces a non-null workspace for the
 *      session (handles pre-backfill rows),
 *   4. that workspace's `ownerId` is the recipient (the student).
 *
 * Additionally rejects rows whose transfer status is one of
 * `{pending, uploading, failed, purged}` so we never notify the student
 * about a recording that the UI would render with a "processing" /
 * "Recording unavailable" / "Deleted" pill. `undefined` (legacy) and
 * `"ready"` both pass.
 *
 * The `reason` enum is the contract with the Trigger task — it lets the
 * task surface a precise failure mode to the operator (and to the
 * future admin sweep that picks up `pending_visibility` rows after the
 * maxAttempts timeout).
 *
 * Internal only: not callable from a public client. Trigger.dev tasks
 * call it via `ctx.runQuery(internal.sessions.getSessionVisibilityForStudentOwner, …)`
 * inside an action so they get the Node runtime. The HTTP-layer caller
 * would need a different shape (admin auth) — out of scope here.
 */
export type RecordingVisibilityReason =
  | "ok"
  | "no_workspace"
  | "not_owner"
  | "no_recording_artifact"
  | "recording_not_ready";

export const getSessionVisibilityForStudentOwner = internalQuery({
  args: {
    sessionId: v.id("sessions"),
    recipientUserId: v.string(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    visible: boolean;
    workspaceId?: Id<"workspaces">;
    reason: RecordingVisibilityReason;
  }> => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      return { visible: false, reason: "no_recording_artifact" };
    }
    if (session.deletedAt !== undefined) {
      return { visible: false, reason: "no_recording_artifact" };
    }
    if (
      session.recordingUrl === undefined &&
      session.recordingTransferStatus === undefined
    ) {
      return { visible: false, reason: "no_recording_artifact" };
    }
    if (
      session.recordingTransferStatus !== undefined &&
      session.recordingTransferStatus !== "ready"
    ) {
      // pending / uploading / failed / purged. None of these are safe
      // to notify about — the UI surfaces them with non-"Play" pills.
      return { visible: false, reason: "recording_not_ready" };
    }

    const workspace = await resolveSessionWorkspace(ctx, session);
    if (!workspace) {
      return { visible: false, reason: "no_workspace" };
    }
    if (workspace.ownerId !== args.recipientUserId) {
      return { visible: false, reason: "not_owner" };
    }
    return { visible: true, workspaceId: workspace._id, reason: "ok" };
  },
});

/**
 * Attaches Daily room metadata (name + URL) to a session.
 *
 * Idempotent at the caller level: if the session already has a
 * `videoRoomName`, the route layer returns the existing value without
 * calling Daily. This mutation always patches, so callers MUST check
 * `session.videoRoomName !== undefined` first.
 *
 * Recovery case: if `videoRoomName` is set but `videoRoomUrl` is empty
 * (a previous request crashed between `createDailyRoom` and this
 * mutation), this mutation patches the URL in place. The route layer
 * detects this state, calls Daily again to recover, and re-invokes
 * `setVideoRoom` with the new URL.
 *
 * `roomRecordingEnabled` (PR #4a) is a snapshot of Daily's current
 * `enable_recording` at the time the room was provisioned. Used by
 * `recordConsent` + `syncRoomRecording` to detect drift when a late
 * consent change would flip the recording setting.
 *
 * Auth: instructor on the session only. Students cannot create rooms
 * — this prevents burning Daily quota or creating orphan rooms.
 */
/**
 * Shared implementation for persisting a Daily room against a session.
 * Split out so both the public `setVideoRoom` mutation (scheduled
 * sessions, instructor-only) and the internal `setVideoRoomInternal`
 * mutation (ad-hoc calls verified by a trusted action) can reuse the
 * same conflict/duplicate checks.
 */
async function setVideoRoomHelper(
  ctx: MutationCtx,
  args: {
    sessionId: Id<"sessions">;
    videoRoomName: string;
    videoRoomUrl: string;
    roomRecordingEnabled: boolean;
  }
): Promise<Doc<"sessions">> {
  const session = await ctx.db.get(args.sessionId);
  if (!session) {
    throw new ConvexError({
      code: "VIDEO_SESSION_NOT_FOUND",
      message: "Session not found",
    });
  }

  if (session.callEndedAt !== undefined) {
    return session;
  }

    if (session.videoRoomName === args.videoRoomName) {
      if (session.videoRoomUrl !== args.videoRoomUrl) {
        await ctx.db.patch(args.sessionId, {
          videoRoomUrl: args.videoRoomUrl,
          roomRecordingEnabled: args.roomRecordingEnabled,
        });
        const updated = await ctx.db.get(args.sessionId);
        if (!updated) {
          throw new ConvexError({
            code: "VIDEO_SESSION_NOT_FOUND",
            message: "Session disappeared after update",
          });
        }
        return updated;
      }
      // Name + URL match — but roomRecordingEnabled may still have
      // drifted if a previous 409-recovery PATCH (in resolveDailyRoom)
      // reconciled Daily to a new consent value. Update the snapshot
      // to keep the drift detector in recordConsent in sync with
      // Daily's actual state.
      if (session.roomRecordingEnabled !== args.roomRecordingEnabled) {
        await ctx.db.patch(args.sessionId, {
          roomRecordingEnabled: args.roomRecordingEnabled,
        });
        const updated = await ctx.db.get(args.sessionId);
        if (!updated) {
          throw new ConvexError({
            code: "VIDEO_SESSION_NOT_FOUND",
            message: "Session disappeared after update",
          });
        }
        return updated;
      }
      return session;
    }


  if (session.videoRoomName !== undefined) {
    throw new ConvexError({
      code: "VIDEO_ROOM_NAME_CONFLICT",
      message:
        "Session already has a different videoRoomName; refusing to overwrite",
    });
  }

  // PR #7: widen-phase uniqueness guard. Prevents two distinct
  // sessions from claiming the same Daily room name — the original
  // guard was only at the read sites
  // (`attachRecordingFromDailyWebhook`, `getSessionByVideoRoomName`)
  // which threw after a duplicate had already been written, so the
  // webhook would 500 on delivery. Now we reject the conflicting
  // assignment up front so the caller can retry with a fresh room.
  //
  // Uses `.first()` (not `.unique()`) so pre-existing duplicates
  // from data drift survive the migrate phase without crashing
  // this code path — `.unique()` would throw on the duplicate and
  // block the new assignment. The actual uniqueness guarantee comes
  // from Convex's serializable OCC: a concurrent `.first()` racing
  // with our `.patch()` would either see our patch (and return
  // non-null on its own `.first()`) or be rejected by OCC, never
  // both. We choose `.first()` here because the schema index does
  // not enforce uniqueness — the only way to prevent duplicates at
  // the moment is this insert-time check.
  const owner = await ctx.db
    .query("sessions")
    .withIndex("by_videoRoomName", (q) =>
      q.eq("videoRoomName", args.videoRoomName),
    )
    .first();
  if (owner !== null) {
    throw new ConvexError({
      code: "VIDEO_ROOM_NAME_TAKEN",
      message: `videoRoomName already assigned to session ${owner._id}; pick a unique name`,
    });
  }

  await ctx.db.patch(args.sessionId, {
    videoRoomName: args.videoRoomName,
    videoRoomUrl: args.videoRoomUrl,
    roomRecordingEnabled: args.roomRecordingEnabled,
  });

  const updated = await ctx.db.get(args.sessionId);
  if (!updated) {
    throw new ConvexError({
      code: "VIDEO_SESSION_NOT_FOUND",
      message: "Session disappeared after update",
    });
  }
  return updated;
}

export const setVideoRoom = mutation({
  args: {
    sessionId: v.id("sessions"),
    videoRoomName: v.string(),
    videoRoomUrl: v.string(),
    roomRecordingEnabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    if (!instructor || instructor.userId !== identity.subject) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_INSTRUCTOR",
        message: "Forbidden: only the session's instructor can create a room",
      });
    }

    // Server-side backstop for Clerk's fixed maximum session lifetime.
    // Do not provision a Daily room for a caller whose session will expire
    // before the call could end. Fails open when the `session_expire_at`
    // claim is absent (legacy token / rollout window).
    assertSessionCanOutliveCall(identity);

    return await setVideoRoomHelper(ctx, args);
  },
});

/**
 * Internal mutation used by the trusted `setVerifiedAdhocVideoRoom`
 * action to persist a verified Daily room for an ad-hoc session. The
 * action has already confirmed the caller is a session participant and
 * that the room exists on Daily, so this mutation only enforces the
 * schema-level checks (no duplicate room names, no overwrites).
 */
export const setVideoRoomInternal = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    videoRoomName: v.string(),
    videoRoomUrl: v.string(),
    roomRecordingEnabled: v.boolean(),
  },
  handler: async (ctx, args) => {
    return await setVideoRoomHelper(ctx, args);
  },
});

/**
 * Marks a video call as ended by setting `callEndedAt`. Either party
 * on the session (instructor OR student) may end the call — both
 * parties need an "End" button on the UI.
 *
 * Idempotent: if `callEndedAt` is already set, the existing value is
 * returned without writing. This means retried/replayed POSTs are safe.
 *
 * Does NOT delete the Daily room — leaving the room up lets the
 * recording webhook (PR #1) fire and attach recording metadata. The
 * room auto-expires 24h after creation via Daily's `eject_at_room_exp`.
 */
export const endCall = mutation({
  args: { sessionId: v.id("sessions") },
  handler: async (ctx, args): Promise<number> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isStudent = identity.subject === session.studentId;

    if (!isInstructor && !isStudent) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message: "Forbidden: only session participants can end the call",
      });
    }

    if (session.callEndedAt !== undefined) {
      return session.callEndedAt;
    }

    const callEndedAt = Date.now();
    await ctx.db.patch(args.sessionId, { callEndedAt });
    return callEndedAt;
  },
});

export type VideoCallRole = "owner" | "participant";

export type SessionRoleForVideo = {
  sessionId: Id<"sessions">;
  role: VideoCallRole;
  /**
   * Snapshot of `enable_recording` at the time the Daily room was created.
   * Used by the token endpoint to decide whether to auto-start cloud recording
   * when the owner joins.
   */
  roomRecordingEnabled: boolean | null;
  /**
   * Combined recording consent at the time the token is requested. Fallback for
   * legacy sessions that predate the `roomRecordingEnabled` snapshot.
   */
  recordingConsent: boolean | null;
  /**
   * Tech Queue id 34: mid-call recording start state. Both null for a
   * normal join; set once an instructor uses the in-call record
   * button. The token route must NOT auto-start recording when either
   * is present — otherwise a reconnect/reload would start a second
   * recording and bypass the one-start gate.
   */
  recordingStartedAt: number | null;
  recordingStartClaimedAt: number | null;
};

/**
 * Resolves a Daily room name to a session and the caller's role
 * (`owner` for the instructor, `participant` for the student on the
 * session's workspace).
 *
 * Role is derived server-side from the authenticated Clerk identity
 * vs. `sessions.instructorId` / the workspace whose `ownerId` matches
 * the caller. NEVER trust a role hint from the URL or request body.
 *
 * Refuses once `callEndedAt` is set — the token endpoint uses this
 * as its sole "call is over" gate (Daily's `eject_after_elapsed` is
 * the second, slower gate). Symmetric for instructor and student:
 * neither can rejoin via a fresh JWT after End Call.
 *
 * Used by `GET /api/video/token/[roomName]` to determine whether the
 * caller should receive an owner-role or participant-role meeting JWT.
 */
/**
 * Identity-scoped preflight for room provisioning. `/api/video/rooms`
 * calls this BEFORE creating a Daily room, so a caller inside the
 * session-expiry window cannot leak an unused room for its 24h expiry. The
 * authoritative write-time check remains in `setVideoRoom`.
 */
export const assertCanJoinCall = query({
  args: {},
  handler: async (ctx): Promise<true> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }
    assertSessionCanOutliveCall(identity);
    return true;
  },
});

export const getSessionByVideoRoomName = query({
  args: { videoRoomName: v.string() },
  handler: async (ctx, args): Promise<SessionRoleForVideo | null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }

    // Server-side backstop for Clerk's fixed maximum session lifetime:
    // the token route cannot issue a Daily meeting token to a session
    // that will expire before the call could end. Fails open when the
    // `session_expire_at` claim is absent (legacy token / rollout window).
    assertSessionCanOutliveCall(identity);

    const matches = await ctx.db
      .query("sessions")
      .withIndex("by_videoRoomName", (q) =>
        q.eq("videoRoomName", args.videoRoomName)
      )
      .collect();

    if (matches.length === 0) {
      return null;
    }
    // PR #7 MIGRATE phase: removed the legacy `if (matches.length > 1)
    // throw` guard. Safety case rests on three layers:
    //   1. Write-time uniqueness enforced by `setVideoRoom` (PR #611,
    //      `convex/sessions.ts:1278-1296`).
    //   2. Initial audit confirmed zero drift on 2026-07-08
    //      (totalSessions=2, sessionsWithVideoRoomName=0).
    //   3. Continuous re-verification via the internal audit query
    //      `internal.audit.videoRoomNameAudit.auditVideoRoomNames`
    //      (see `convex/audit/videoRoomNameAudit.ts`). Re-run before
    //      any future migration that touches `sessions.videoRoomName`.
    // If drift reappears from an out-of-band source (dashboard edit,
    // legacy mutation), `matches[0]` below silently picks the first
    // match by `_id` index order — the caller here would then receive
    // a `SessionRoleForVideo` derived from the wrong session, which
    // can grant an unintended owner-role JWT.
    const session = matches[0];

    if (session.callEndedAt !== undefined) {
      return null;
    }

    const instructor = await ctx.db.get(session.instructorId);
    let role: VideoCallRole | null = null;
    if (instructor && instructor.userId === identity.subject) {
      role = "owner";
    } else {
      const workspaces = await ctx.db
        .query("workspaces")
        .withIndex("by_ownerId", (q) => q.eq("ownerId", session.studentId))
        .collect();

      const matchingWorkspace = workspaces.find(
        (w) =>
          w.instructorId === session.instructorId &&
          w.endedAt === undefined &&
          w.deletedAt === undefined
      );

      if (
        matchingWorkspace !== undefined &&
        matchingWorkspace.ownerId === identity.subject
      ) {
        role = "participant";
      }
    }

    if (role === null) {
      return null;
    }

    return {
      sessionId: session._id,
      role,
      roomRecordingEnabled: session.roomRecordingEnabled ?? null,
      recordingConsent: session.recordingConsent ?? null,
      recordingStartedAt: session.recordingStartedAt ?? null,
      recordingStartClaimedAt: session.recordingStartClaimedAt ?? null,
    };
  },
});

/**
 * PR #4c-1: returns the list of call recordings that the caller can
 * see for the given workspace. Each item has the S3 key the route
 * layer turns into a signed URL — the key is safe to return because
 * it never grants unauthenticated B2 access (the route gates first,
 * then signs).
 *
 * Filter:
 * - `recordingUrl !== undefined` (sessions that never produced a
 *   recording, or recordings still being processed by Daily)
 * - `deletedAt === undefined` (soft-deleted sessions hidden)
 * - `instructorId === workspace.instructorId` (workspaces are 1:1
 *   with an instructor in this app)
 *
 * Auth: re-uses the existing `getWorkspaceRole` shape (instructor on
 * the workspace, owner of the workspace, or admin). Throws on
 * forbidden so the caller can't enumerate recordings they don't own.
 *
 * Returns up to 50 sessions sorted by `callStartedAt` desc — bounded
 * so a long-running instructor with hundreds of calls doesn't bloat
 * the response. Pagination can come later if usage warrants it.
 */
export type CallRecording = {
  sessionId: Id<"sessions">;
  callStartedAt: number | null;
  callEndedAt: number | null;
  recordingDurationSeconds: number | null;
  participantName: string | null;
  isAdhoc: boolean;
  // PR video-recording-to-b2: surfaces the Daily → B2 transfer
  // pipeline state to the UI so it can render a "Processing" /
  // "Failed" pill. `null` means the row predates the transfer
  // pipeline (legacy PR #4c-1 with a raw Daily s3_key still in
  // `recordingUrl`); treat it as `ready` for display purposes so
  // pre-fix recordings keep showing Play/Download — broken-but-
  // honest matches the existing UX, and the audit migration can
  // clean these up in NARROW.
  recordingTransferStatus: "pending" | "uploading" | "ready" | "failed" | "purged" | null;
  recordingTransferAttempts: number | null;
  // Sanitized bucket describing the last failure, mapped from the
  // raw `recordingTransferError` server-side. The raw message is
  // intentionally NOT returned to the client (it can contain
  // presigned URLs, B2 endpoint diagnostics, etc.); the UI
  // translates the code to a user-facing string via
  // `summarizeTransferError` in `apps/platform/components/workspace/calls-tab.tsx`.
  recordingTransferErrorCode:
    | "daily_purged"
    | "storage"
    | "network"
    | "unknown"
    | null;
  // Server-derived permission to surface the manual "Retry transfer"
  // button. True only when (a) the transfer has terminally failed,
  // AND (b) the caller is the instructor on the session. The
  // workspace owner (student side) does NOT get the retry control
  // because the underlying retry endpoint is instructor-only — the
  // UI previously rendered the button for everyone, leaking the
  // affordance to viewers who would get a 403 on click.
  canRetryRecording: boolean;
  // Daily-side cleanup state, independent of the B2 transfer. A failed
  // cleanup keeps the recording playable but leaves the Daily source
  // in place until it is retried or Daily purges it.
  recordingDailyCleanupStatus: "pending" | "done" | "failed" | null;
  // Server-derived permission for the "Retry cleanup" affordance:
  // instructor only, B2 copy ready, Daily delete failed.
  canRetryCleanup: boolean;
  // R12: scheduled deletion time (ms epoch). Stamped by
  // `attachRecordingFromB2Upload` at `now + retentionDays` and
  // backfilled for legacy rows by
  // `convex/migrations/backfillRecordingExpiry.ts`. Safe to
  // expose: it's the same data the user already sees in the
  // warning banner / modal countdown.
  recordingExpiresAt: number | null;
  // R12: actual deletion time (ms epoch). Set ONLY when the
  // retention-cleanup Trigger deletes the B2 object and flips
  // `recordingTransferStatus = "purged"`. Distinct from
  // `recordingExpiresAt` (the planned time) so the UI can show
  // "Auto-deleted on May 14" with a planned-vs-actual diff
  // if the cleanup ran late.
  recordingDeletedAt: number | null;
};

export const getCallRecordingsForWorkspace = query({
  args: {
    workspaceId: v.id("workspaces"),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    page: CallRecording[];
    isDone: boolean;
    continueCursor: string;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) {
      return { page: [], isDone: true, continueCursor: "" };
    }
    if (workspace.deletedAt !== undefined) {
      return { page: [], isDone: true, continueCursor: "" };
    }
    if (workspace.instructorId === undefined) {
      return { page: [], isDone: true, continueCursor: "" };
    }

    const instructor = await ctx.db.get(workspace.instructorId);
    const isInstructor =
      instructor !== null &&
      instructor.userId === identity.subject;
    const isOwner = workspace.ownerId === identity.subject;

    if (!isInstructor && !isOwner) {
      throw new Error("Forbidden");
    }

    const requestedItems = args.paginationOpts.numItems;
    const numItems = Math.min(Math.max(requestedItems, 1), 50);

    // Greptile R5 P1: paginate the pair-wide recording index directly so the
    // cursor advances naturally across pages. The previous design dual-read a
    // workspaceId-backed index AND scanned a fixed (targetRecordings + 1)
    // prefix of two legacy indexes, which meant that once the linked cursor
    // reported `isDone: true` the function still reported `isDone: false`
    // (because the legacy scans could keep filling), while older recordings
    // past that fixed prefix were never reached on any page.
    //
    // The chosen index covers BOTH post-migration rows (where
    // `workspaceId` is set and `hasRecordingArtifact === true`) AND
    // pre-migration rows that have a `recordingUrl` written but predate the
    // workspaceId backfill, because every code path that writes a recording
    // URL also flips `hasRecordingArtifact` to true (see
    // `attachRecordingFromB2Upload` and the calendar-event sync at
    // `createSession`). The resolver below dedupes by `_id` so the user only
    // sees recordings that actually belong to THIS workspace.
    //
    // Greptile R5 P5: the paginated index only matches rows where
    // `hasRecordingArtifact === true`. Pre-migration rows that ONLY
    // have `recordingTransferStatus` set (the late-stage transfer
    // pipeline flipped transfer status BEFORE the workspace backfill
    // ran `hasRecordingArtifact`) would be invisible to this query
    // until the backfill completes. A secondary `.take()` per
    // transfer-status value was tried here but the lack of a stable
    // cursor on the secondary scan (only one `.paginate()` per query
    // function execution is allowed) caused those rows to re-emit on
    // every page. The chosen mitigation is the deploy-time
    // pre-requisite documented below — `backfillSessionWorkspaceLinks`
    // flips `hasRecordingArtifact` on every row that has a recording
    // URL or transfer status, so this query is correct post-backfill.
    // The migration is idempotent and safe to re-run.
    const candidatePage = await ctx.db
      .query("sessions")
      .withIndex(
        "by_instructor_student_hasRecordingArtifact_callStartedAt",
        (q) =>
          q
            .eq("instructorId", workspace.instructorId!)
            .eq("studentId", workspace.ownerId)
            .eq("hasRecordingArtifact", true)
      )
      .order("desc")
      .paginate({ numItems, cursor: args.paginationOpts.cursor });

    // Resolve workspaceId for each row in the paginated page. Rows whose
    // `workspaceId` is already set match this workspace directly; rows
    // pre-dating the backfill fall through to `resolveSessionWorkspace`
    // which uses pack/pair-workspace evidence to determine the right
    // workspace. Greptile R5 P5: the paginated index requires
    // `hasRecordingArtifact === true`. The deploy-time pre-requisite is
    // that `convex/migrations.ts:backfillSessionWorkspaceLinks` has
    // completed — it flips `hasRecordingArtifact` on every row that has
    // a `recordingUrl` or `recordingTransferStatus`, so this query is
    // correct post-backfill. The migration is idempotent and safe to
    // re-run.
    const resolvedSessions: Doc<"sessions">[] = [];
    const seenIds = new Set<Id<"sessions">>();
    for (const session of candidatePage.page) {
      if (seenIds.has(session._id)) continue;
      if (session.deletedAt !== undefined) continue;
      if (
        session.recordingUrl === undefined &&
        session.recordingTransferStatus === undefined
      ) {
        continue;
      }
      seenIds.add(session._id);
      if (session.workspaceId !== undefined) {
        if (session.workspaceId === workspace._id) {
          resolvedSessions.push(session);
        }
        continue;
      }
      const resolvedWorkspace = await resolveSessionWorkspace(ctx, session);
      if (resolvedWorkspace?._id === workspace._id) {
        resolvedSessions.push(session);
      }
    }

    const ownerUser = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", workspace.ownerId))
      .first();
    const ownerFullName =
      [ownerUser?.firstName, ownerUser?.lastName].filter(Boolean).join(" ") ||
      ownerUser?.email ||
      null;

    const visibleRecordings: CallRecording[] = resolvedSessions
      .map((s) => ({
        sessionId: s._id,
        callStartedAt: s.callStartedAt ?? null,
        callEndedAt: s.callEndedAt ?? null,
        recordingDurationSeconds: s.recordingDurationSeconds ?? null,
        participantName: ownerFullName,
        isAdhoc: s.isAdhoc ?? false,
        recordingTransferStatus: s.recordingTransferStatus ?? null,
        recordingTransferAttempts: s.recordingTransferAttempts ?? null,
        recordingTransferErrorCode:
          s.recordingTransferStatus === "failed"
            ? classifyTransferError(s.recordingTransferError)
            : null,
        canRetryRecording:
          isInstructor && s.recordingTransferStatus === "failed",
        recordingDailyCleanupStatus: s.recordingDailyCleanupStatus ?? null,
        canRetryCleanup:
          isInstructor &&
          s.recordingTransferStatus === "ready" &&
          s.recordingDailyCleanupStatus === "failed",
        // R12: surface the retention deadline so the UI can render
        // a per-row countdown. `null` for legacy rows that haven't
        // been backfilled yet (the migration script fills these
        // in once, idempotently).
        recordingExpiresAt: s.recordingExpiresAt ?? null,
        recordingDeletedAt: s.recordingDeletedAt ?? null,
      }))
      // Sort by callStartedAt desc — nulls last so ad-hoc calls
      // with no start timestamp sink to the bottom. This sorts the
      // slice we read for the page so the user sees most-recent-first
      // even when some rows in the underlying pair-wide scan belong
      // to a different workspace and were filtered out above.
      .sort((a, b) => {
        if (a.callStartedAt === null && b.callStartedAt === null) return 0;
        if (a.callStartedAt === null) return 1;
        if (b.callStartedAt === null) return -1;
        return b.callStartedAt - a.callStartedAt;
      })
      .slice(0, numItems);

    // Greptile R5 P1: report `isDone` based on the pair-wide paginate,
    // not on whether the resolver produced `numItems` rows. If the
    // candidate page was filled but the resolver dropped everything
    // (e.g. all rows belonged to a different workspace), we still
    // forward the cursor — otherwise the UI would loop forever.
    // The cursor advances naturally as the underlying index walk
    // progresses, so older recordings remain reachable across pages.
    return {
      page: visibleRecordings,
      isDone: candidatePage.isDone,
      continueCursor: candidatePage.continueCursor,
    };
  },
});

/**
 * Returns the sessions for a workspace that have a Daily room but no
 * recording has been attached yet (no `recordingUrl` and no transfer
 * status). Used by the manual recording sync fallback to backfill
 * recordings that were created on Daily.co but missed by the webhook.
 *
 * Auth: instructor on the workspace or owner of the workspace.
 */
export const getSessionsMissingRecordingsForWorkspace = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions">; videoRoomName: string }[]> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];

    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) return [];
    if (workspace.deletedAt !== undefined || workspace.endedAt !== undefined) {
      return [];
    }
    if (workspace.instructorId === undefined) return [];

    const instructor = await ctx.db.get(workspace.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isOwner = workspace.ownerId === identity.subject;
    if (!isInstructor && !isOwner) {
      throw new Error("Forbidden");
    }

    const result = await ctx.db
      .query("sessions")
      .withIndex("by_instructorId_studentId", (q) =>
        q
          .eq("instructorId", workspace.instructorId!)
          .eq("studentId", workspace.ownerId)
      )
      .order("desc")
      .take(50);

    const missing: { sessionId: Id<"sessions">; videoRoomName: string }[] = [];
    for (const session of result) {
      if (
        session.deletedAt !== undefined ||
        session.videoRoomName === undefined ||
        session.recordingUrl !== undefined ||
        session.recordingTransferStatus !== undefined
      ) {
        continue;
      }
      const resolvedWorkspace = await resolveSessionWorkspace(ctx, session);
      if (resolvedWorkspace?._id === workspace._id) {
        missing.push({
          sessionId: session._id,
          videoRoomName: session.videoRoomName,
        });
      }
    }
    return missing;
  },
});

/**
 * Returns true if the authenticated user is allowed to trigger a manual
 * recording sync for the workspace. Mirrors the auth rules of
 * `getSessionsMissingRecordingsForWorkspace`.
 */
export const canSyncRecordingsForWorkspace = query({
  args: { workspaceId: v.id("workspaces") },
  handler: async (ctx, args): Promise<boolean> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return false;

    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) return false;
    if (workspace.deletedAt !== undefined || workspace.endedAt !== undefined) {
      return false;
    }
    if (workspace.instructorId === undefined) return false;

    const instructor = await ctx.db.get(workspace.instructorId);
    if (instructor !== null && instructor.userId === identity.subject) {
      return true;
    }
    return workspace.ownerId === identity.subject;
  },
});

/**
 * Maps the raw `recordingTransferError` (server-side diagnostic
 * text, never returned to the client) to one of four sanitized
 * buckets that the UI uses to render a friendly explanation.
 *
 * The "not found" branch deliberately requires BOTH "daily" and
 * "not found" — without "daily", generic "B2 bucket not found"
 * messages would be misclassified as a Daily purge, telling the
 * user "retry won't help" when the real cause is a missing B2
 * bucket (which retry CAN recover once ops re-create the bucket).
 */
function classifyTransferError(
  raw: string | undefined
): CallRecording["recordingTransferErrorCode"] {
  if (raw === undefined || raw.length === 0) {
    return "unknown";
  }
  const lower = raw.toLowerCase();
  if (
    lower.includes("auto-purged") ||
    (lower.includes("daily") && lower.includes("not found"))
  ) {
    return "daily_purged";
  }
  if (
    lower.includes("b2") ||
    lower.includes("credentials") ||
    lower.includes("bucket") ||
    lower.includes("storage")
  ) {
    return "storage";
  }
  if (
    lower.includes("timeout") ||
    lower.includes("econnreset") ||
    lower.includes("network") ||
    lower.includes("fetch")
  ) {
    return "network";
  }
  return "unknown";
}
export type ActiveSessionForWorkspace = {
  sessionId: Id<"sessions">;
  roomName: string;
  roomUrl: string;
  startedAt: number;
};

/**
 * Returns the most recently-started in-progress session for a workspace,
 * or null if there is none. "In progress" means `callStartedAt` is set,
 * within the last 4 hours, and `callEndedAt` is undefined.
 *
 * The workspace must NOT be ended or deleted — even an active session
 * on an ended workspace returns null (the workspace is being torn down).
 *
 * Auth: caller must be the workspace owner (student) OR the workspace's
 * instructor. Anyone else gets null.
 *
 * Powers `GET /api/video/active/[workspaceId]` so the workspace UI
 * can mount the VideoPanel without polling every session.
 */
export const getActiveSessionForWorkspace = query({
  args: {
    workspaceId: v.id("workspaces"),
  },
  handler: async (ctx, args): Promise<ActiveSessionForWorkspace | null> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return null;
    }

    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) {
      return null;
    }
    if (workspace.endedAt !== undefined || workspace.deletedAt !== undefined) {
      return null;
    }

    const isOwner = workspace.ownerId === identity.subject;
    let isInstructor = false;
    if (workspace.instructorId !== undefined) {
      const instructor = await ctx.db.get(workspace.instructorId);
      if (instructor && instructor.userId === identity.subject) {
        isInstructor = true;
      }
    }

    if (!isOwner && !isInstructor) {
      return null;
    }

    const callActiveWindowStart = Date.now() - 4 * 60 * 60 * 1000;

    if (workspace.instructorId === undefined) {
      return null;
    }

    // Use `by_studentId_status_scheduledAt` instead of `by_studentId`
    // so the read is bounded to recent scheduled sessions, then
    // in-memory filter for the active-call conditions. In-memory
    // filter (Array.filter) on a bounded set is allowed — only
    // Convex query builder `.filter()` is disallowed per the
    // guidelines. Sort by `callStartedAt` desc to pick the most
    // recently started active session (avoids the previous behavior
    // where `.collect()` returned all matches in arbitrary order).
    const sessions = await ctx.db
      .query("sessions")
      .withIndex("by_studentId_status_scheduledAt", (q) =>
        q
          .eq("studentId", workspace.ownerId)
          .eq("status", "scheduled")
          .gte("scheduledAt", callActiveWindowStart)
      )
      .order("asc")
      .take(50);

    const active = sessions
      .filter(
        (s) =>
          s.instructorId === workspace.instructorId &&
          (s.workspaceId === undefined || s.workspaceId === workspace._id) &&
          s.callStartedAt !== undefined &&
          s.callStartedAt > callActiveWindowStart &&
          s.callEndedAt === undefined &&
          s.videoRoomName !== undefined
      )
      .sort((a, b) => (b.callStartedAt ?? 0) - (a.callStartedAt ?? 0))[0];

    if (!active || active.callStartedAt === undefined) {
      return null;
    }

    return {
      sessionId: active._id,
      roomName: active.videoRoomName!,
      roomUrl: active.videoRoomUrl!,
      startedAt: active.callStartedAt!,
    };
  },
});

/**
 * Window (in ms) during which a session is "joinable" — participants may
 * start the call. Centered on `scheduledAt`; the window opens 15 minutes
 * before the scheduled start and closes 4 hours after it (matching
 * `DAILY_MAX_RECORDING_SECONDS` / 4h active window in PR #2).
 */
export const JOIN_WINDOW_BEFORE_MS = 15 * 60 * 1000;
export const JOIN_WINDOW_AFTER_MS = 4 * 60 * 60 * 1000;

export type CurrentOrUpcomingSession = {
  sessionId: Id<"sessions">;
  scheduledAt: number;
  status: "active" | "joinable" | "scheduled";
  startedAt: number | null;
  videoRoomName: string | null;
  videoRoomUrl: string | null;
  participantName: string;
  /**
   * Clerk user id of the student on this session. Surfaces on the
   * client so the workspace UI can gate role-specific affordances
   * (e.g. only the student side hides the Join Call button when the
   * call is joinable but no one has marked it started yet — the
   * instructor keeps their "Start Call" / "Join Call" affordance).
   */
  studentId: string;
  windowOpensAt: number;
  windowClosesAt: number;
  /**
   * Last recorded consent value, or null if no consent has been captured
   * yet (e.g., an ad-hoc session whose creator hasn't confirmed). The
   * consent modal defaults to this when present and to `true` for
   * newly-booked sessions (the booking form sets `recordingConsent:
   * true`). Nullable so the UI can show "no choice yet" rather than
   * guessing.
   */
  recordingConsent: boolean | null;
  /**
   * Tech Queue id 34: confirmed mid-call recording start, or null.
   * Persists across reloads/reconnects so the record button stays
   * closed after the first confirmed recording.
   */
  recordingStartedAt: number | null;
  /**
   * Tech Queue id 34: a start attempt currently in flight (or an
   * abandoned one inside its takeover TTL), or null. The UI keeps the
   * button closed while this is fresh; after the TTL a retry can take
   * the claim over.
   */
  recordingStartClaimedAt: number | null;
};

/**
 * Returns the current or upcoming session for a workspace.
 *
 * Priority: an in-progress call (`callStartedAt` set, `callEndedAt`
 * undefined, `videoRoomName` set) wins over an upcoming scheduled session.
 * Otherwise, returns the next scheduled session within 24 hours (so the
 * UI can show a countdown) — even if outside the join window, the
 * caller can render a disabled Join button with the time remaining.
 *
 * The workspace must NOT be ended or deleted, and the caller must be
 * the workspace owner (student) OR the workspace's instructor. Anyone
 * else gets null.
 *
 * Powers the Join Call button on the workspace UI (PR #3): the button
 * is enabled only when `status === "active" | "joinable"`.
 */
/**
 * Internal helper that implements the current-or-upcoming session
 * selection logic for a single workspace. Extracted so it can be reused
 * by the batch active-session lookup used for the workspace-list "LIVE"
 * indicator without creating a circular dependency.
 */
async function getCurrentOrUpcomingSessionForWorkspaceHelper(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">
): Promise<CurrentOrUpcomingSession | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    return null;
  }

  const workspace = await ctx.db.get(workspaceId);
  if (!workspace) {
    return null;
  }
  if (workspace.endedAt !== undefined || workspace.deletedAt !== undefined) {
    return null;
  }
  if (workspace.instructorId === undefined) {
    return null;
  }

  const isOwner = workspace.ownerId === identity.subject;
  let isInstructor = false;
  const instructor = await ctx.db.get(workspace.instructorId);
  if (instructor && instructor.userId === identity.subject) {
    isInstructor = true;
  }

  if (!isOwner && !isInstructor) {
    return null;
  }

  const now = Date.now();

  // Bounded read scoped to the next ~30 days of scheduled sessions.
  // Uses the compound index `by_studentId_status_scheduledAt` so the
  // result is deterministically ordered by `scheduledAt` ascending —
  // `.take(50)` is guaranteed to include the next-upcoming session
  // regardless of how many historical sessions exist (which the
  // previous `by_studentId`-only query could not guarantee). Also
  // restricts to status="scheduled" because every active call still
  // has status="scheduled" until `endCall` transitions it, so this
  // index covers both active and upcoming candidates.
  const historyStart = now - 4 * 60 * 60 * 1000;
  const futureEnd = now + 30 * 24 * 60 * 60 * 1000;

  const sessions = await ctx.db
    .query("sessions")
    .withIndex("by_studentId_status_scheduledAt", (q) =>
      q
        .eq("studentId", workspace.ownerId)
        .eq("status", "scheduled")
        .gte("scheduledAt", historyStart)
        .lte("scheduledAt", futureEnd)
    )
    .order("asc")
    .take(50);

  if (sessions.length === 0) {
    return null;
  }

  // Narrow to the workspace's instructor. The compound index is
  // scoped by `studentId` only — instructor filtering is in-memory
  // because `instructorId` is not part of any compound index that
  // also includes `studentId`. The result set is already bounded
  // (≤ 50), so an in-memory filter is fine.
  const scoped = sessions.filter(
    (s) =>
      s.instructorId === workspace.instructorId &&
      (s.workspaceId === undefined || s.workspaceId === workspace._id) &&
      s.deletedAt === undefined
  );
  if (scoped.length === 0) {
    return null;
  }

  // Pick the most recently started active session, if any. We sort
  // by `callStartedAt` desc instead of using `find()` so a stale
  // earlier-scheduled active session can't beat a freshly started
  // one (which would otherwise happen if `.order("asc")` returned
  // an older session first in the index).
  const active = scoped
    .filter(
      (s) =>
        s.callStartedAt !== undefined &&
        s.callEndedAt === undefined &&
        s.videoRoomName !== undefined
    )
    .sort((a, b) => (b.callStartedAt ?? 0) - (a.callStartedAt ?? 0))[0];
  if (active && active.callStartedAt !== undefined) {
    const participantName = isInstructor
      ? await resolveStudentName(ctx, active.studentId)
      : await resolveInstructorName(ctx, instructor);
    return {
      sessionId: active._id,
      scheduledAt: active.scheduledAt,
      status: "active",
      startedAt: active.callStartedAt,
      videoRoomName: active.videoRoomName ?? null,
      videoRoomUrl: active.videoRoomUrl ?? null,
      participantName,
      studentId: active.studentId,
      windowOpensAt: active.scheduledAt - JOIN_WINDOW_BEFORE_MS,
      windowClosesAt: active.callStartedAt + JOIN_WINDOW_AFTER_MS,
      recordingConsent: active.recordingConsent ?? null,
      recordingStartedAt: active.recordingStartedAt ?? null,
      recordingStartClaimedAt: active.recordingStartClaimedAt ?? null,
    };
  }

  const upcomingWindowEnd = now + 24 * 60 * 60 * 1000;

  // Ad-hoc catch-up calls beat any stale, never-started scheduled
  // session for the "next session to act on" pick. Without this
  // branch, `scoped.find` returns the EARLIEST `scheduledAt`
  // (`scoped` is ascending), which can hide a freshly-created ad-hoc
  // call behind a row that nobody can join. We pick the most recent
  // ad-hoc in case multiple exist.
  const adHocUpcoming = scoped
    .filter(
      (s) =>
        s.callStartedAt === undefined &&
        s.isAdhoc === true &&
        s.scheduledAt <= upcomingWindowEnd
    )
    .sort((a, b) => b.scheduledAt - a.scheduledAt)[0];

  const upcoming =
    adHocUpcoming ??
    scoped.find(
      (s) =>
        s.callStartedAt === undefined &&
        s.isAdhoc !== true &&
        s.scheduledAt <= upcomingWindowEnd
    );

  if (!upcoming) {
    return null;
  }

  const windowOpensAt = upcoming.scheduledAt - JOIN_WINDOW_BEFORE_MS;
  const windowClosesAt = upcoming.scheduledAt + JOIN_WINDOW_AFTER_MS;

  const status: "joinable" | "scheduled" =
    now >= windowOpensAt && now <= windowClosesAt ? "joinable" : "scheduled";

  const participantName = isInstructor
    ? await resolveStudentName(ctx, upcoming.studentId)
    : await resolveInstructorName(ctx, instructor);

  return {
    sessionId: upcoming._id,
    scheduledAt: upcoming.scheduledAt,
    status,
    startedAt: null,
    videoRoomName: null,
    videoRoomUrl: null,
    participantName,
    studentId: upcoming.studentId,
    windowOpensAt,
    windowClosesAt,
    recordingConsent: upcoming.recordingConsent ?? null,
    recordingStartedAt: upcoming.recordingStartedAt ?? null,
    recordingStartClaimedAt: upcoming.recordingStartClaimedAt ?? null,
  };
}

export const getCurrentOrUpcomingSessionForWorkspace = query({
  args: {
    workspaceId: v.id("workspaces"),
  },
  handler: async (ctx, args): Promise<CurrentOrUpcomingSession | null> => {
    return getCurrentOrUpcomingSessionForWorkspaceHelper(ctx, args.workspaceId);
  },
});

/**
 * Returns active/joinable sessions for a set of workspaces in one
 * round-trip. Powers the workspace-list "LIVE" indicator so every row
 * can show whether a call is ongoing without making a separate query
 * per workspace.
 */
export const getActiveSessionsForWorkspaces = query({
  args: {
    workspaceIds: v.array(v.id("workspaces")),
  },
  handler: async (
    ctx,
    args
  ): Promise<Record<Id<"workspaces">, { sessionId: Id<"sessions">; status: "active" | "joinable" }>> => {
    const result: Record<Id<"workspaces">, { sessionId: Id<"sessions">; status: "active" | "joinable" }> = {};
    for (const workspaceId of args.workspaceIds) {
      const session = await getCurrentOrUpcomingSessionForWorkspaceHelper(ctx, workspaceId);
      if (session && (session.status === "active" || session.status === "joinable")) {
        result[workspaceId] = { sessionId: session.sessionId, status: session.status };
      }
    }
    return result;
  },
});

async function resolveInstructorName(
  ctx: QueryCtx,
  instructor: Doc<"instructors"> | null
): Promise<string> {
  if (!instructor) return "Instructor";
  if (instructor.name) return instructor.name;
  if (instructor.userId) {
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", instructor.userId!))
      .first();
    if (user?.firstName) {
      return user.lastName ? `${user.firstName} ${user.lastName}` : user.firstName;
    }
    if (user?.email) return user.email;
  }
  return "Instructor";
}

async function resolveStudentName(
  ctx: QueryCtx,
  studentId: string
): Promise<string> {
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", studentId))
    .first();
  if (!user) return "Student";
  if (user.firstName) {
    return user.lastName ? `${user.firstName} ${user.lastName}` : user.firstName;
  }
  if (user.email) return user.email;
  return "Student";
}

/**
 * Marks a video call as started by setting `callStartedAt`. Either party
 * on the session (instructor OR student) may start the call.
 *
 * Idempotent: if `callStartedAt` is already set, the existing value is
 * returned without writing. This means the Join Call button is safe to
 * double-click and the same timestamp is used across reconnects.
 *
 * Authorization matches `endCall`: the caller must be the session's
 * instructor (matched via `instructor.userId === identity.subject`)
 * or the session's student (`session.studentId === identity.subject`).
 *
 * Used by the Join Call button on the workspace UI. After this mutation
 * returns, the caller fetches a Daily meeting token via
 * `GET /api/video/token/[roomName]` and joins the Daily room.
 */
export const markCallStarted = mutation({
  args: { sessionId: v.id("sessions") },
  handler: async (ctx, args): Promise<number> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isStudent = identity.subject === session.studentId;

    if (!isInstructor && !isStudent) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message: "Forbidden: only session participants can start the call",
      });
    }

    // Server-side backstop for Clerk's fixed maximum session lifetime.
    // A direct client call could otherwise set `callStartedAt` (showing
    // "Call in progress") for a session that will be interrupted. Fails
    // open when the `session_expire_at` claim is absent (legacy token /
    // rollout window).
    assertSessionCanOutliveCall(identity);

    if (session.callEndedAt !== undefined) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_CALL_ENDED",
        message: "Forbidden: call has already ended",
      });
    }

    // The Daily room must already exist before we mark the call as
    // started. Otherwise the Join flow has no `videoRoomName` to
    // request a meeting token against, and the client never gets a
    // joinable room URL. The client is expected to call
    // `POST /api/video/rooms` first (which routes to `setVideoRoom`
    // and creates the Daily room). This precondition prevents a
    // stale `callStartedAt` from being persisted without a backing
    // room.
    if (session.videoRoomName === undefined) {
      throw new ConvexError({
        code: "VIDEO_ROOM_NAME_CONFLICT",
        message:
          "Forbidden: cannot start a call without a Daily room. Ensure POST /api/video/rooms has been called first.",
      });
    }

    if (session.callStartedAt !== undefined) {
      return session.callStartedAt;
    }

    // Enforce the join window server-side. The UI hides the Join
    // button outside this window, but a raw Convex call could
    // bypass that — refuse to set callStartedAt if the caller is
    // trying to start a call outside [scheduledAt - 15min,
    // scheduledAt + 4h]. Symmetric with `endCall` and PR #2's
    // `getSessionByVideoRoomName` returning null after `callEndedAt`.
    const now = Date.now();
    const windowOpensAt = session.scheduledAt - JOIN_WINDOW_BEFORE_MS;
    const windowClosesAt = session.scheduledAt + JOIN_WINDOW_AFTER_MS;
    if (now < windowOpensAt || now > windowClosesAt) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_OUTSIDE_JOIN_WINDOW",
        message: "Forbidden: cannot start a call outside the join window",
      });
    }

    const callStartedAt = now;
    await ctx.db.patch(args.sessionId, { callStartedAt });

    // After the call is marked started, auto-create the live
    // session note for this workspace. The internal mutation is
    // idempotent via `by_sessionId_isLiveSessionNote`, so two
    // participants joining simultaneously can each trigger
    // `markCallStarted` without producing a duplicate note (only the
    // first one writes; subsequent calls return the existing row).
    // We look up the workspace from the session before calling so
    // the new note lands in the right workspace tab.
    //
    // PR #4b (Greptile R1 P1): a student/instructor pair can have
    // multiple historical workspaces (closed, archived, or in rare
    // cases overlapping active ones). Pick the workspace for this
    // call deterministically:
    //
    //   1. Active pair workspace (most recently created by `_id`
    //      descending — `_id` order in Convex is random, so fall back
    //      to first match if `_creationTime` is unavailable)
    //   2. Most-recently-closed pair workspace (`endedAt` descending)
    //   3. Any non-deleted pair workspace
    //
    // We always filter by `instructorId === session.instructorId`
    // because the ownerId index returns every workspace the student
    // ever owned across all instructors.
    try {
      const candidateWorkspaces = await ctx.db
        .query("workspaces")
        .withIndex("by_ownerId", (q) => q.eq("ownerId", session.studentId))
        .collect();

      const pairWorkspaces = candidateWorkspaces.filter(
        (w) => w.instructorId === session.instructorId
      );
      const activePair = pairWorkspaces.filter(
        (w) => w.deletedAt === undefined && w.endedAt === undefined
      );
      const nonDeletedPair = pairWorkspaces.filter(
        (w) => w.deletedAt === undefined
      );

      const matching =
        (activePair.length > 0 ? activePair : null) ??
        (nonDeletedPair.length > 0
          ? [...nonDeletedPair].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
          : null) ??
        (pairWorkspaces.length > 0 ? pairWorkspaces : null);

      if (matching && matching.length > 0) {
        // Active workspaces: pick first. Closed: pick the most
        // recently ended (largest endedAt). Any: pick first.
        const chosen =
          matching === activePair
            ? matching[0]
            : matching === pairWorkspaces
              ? matching[0]
              : matching[0];
        await ctx.runMutation(
          internal.workspaces.createLiveSessionNote,
          {
            sessionId: args.sessionId,
            workspaceId: chosen._id,
          }
        );
      }
    } catch (err) {
      // The live-note write is a non-critical enrichment; do not
      // fail `markCallStarted` if it errors. Logged for ops to
      // catch in production.
      console.error(
        "[sessions.markCallStarted] live session note creation failed",
        err
      );
    }

    return callStartedAt;
  },
});


/**
 * Participant-only mutation that creates a synthetic `sessions` row
 * for an ad-hoc (catch-up) call started outside any scheduled session.
 *
 * Used by `POST /api/video/start-adhoc` (PR #4a). The route handler
 * then calls `setVideoRoom` to provision a Daily room against the
 * returned `sessionId`. This split lets the route do the Daily REST
 * call (with its retry-on-409 logic) while the database write happens
 * here, transactionally.
 *
 * Auth: caller must be either the workspace's instructor or the
 * workspace owner (student), matched via `identity.subject`.
 *
 * The synthetic row has `isAdhoc: true`, `sessionPackId: undefined`
 * (ad-hoc calls don't consume pack quota; PR #4a widened the field to
 * optional), `recordingConsent: args.recordingConsent` (set by the
 * caller after the consent modal — defaults to `true` for instructor-
 * initiated calls per `docs/plans/video-calling.md:343`).
 *
 * `scheduledAt` is set to `Date.now()` so the existing join-window
 * logic in `markCallStarted` (PR #3) treats it as currently in-window
 * and the session appears in `getCurrentOrUpcomingSessionForWorkspace`
 * immediately for the other party.
 */
export const startAdhocCall = mutation({
  args: {
    workspaceId: v.id("workspaces"),
    recordingConsent: v.boolean(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ sessionId: Id<"sessions"> }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const workspace = await ctx.db.get(args.workspaceId);
    if (!workspace) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Workspace not found",
      });
    }
    if (
      workspace.endedAt !== undefined ||
      workspace.deletedAt !== undefined ||
      workspace.archivedAt !== undefined
    ) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        // PR archive-gating: an archived workspace is no longer
        // bookable, so an attempted ad-hoc call returns the same
        // generic error code as ended/deleted rather than leaking
        // the new archive state. The message mirrors the read
        // path so a debugger sees the same language everywhere.
        message: "Workspace is ended, deleted, or archived",
      });
    }
    if (workspace.instructorId === undefined) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Workspace has no instructor",
      });
    }

    const instructor = await ctx.db.get(workspace.instructorId);
    const isInstructor = instructor !== null && instructor.userId === identity.subject;
    const isOwner = workspace.ownerId === identity.subject;
    if (!isInstructor && !isOwner) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message:
          "Forbidden: only the workspace's instructor or student can start an ad-hoc call",
      });
    }

    // Server-side backstop for Clerk's fixed maximum session lifetime.
    // Do not create an ad-hoc session for a caller whose session will
    // expire before the call could end. Fails open when the
    // `session_expire_at` claim is absent (legacy token / rollout window).
    assertSessionCanOutliveCall(identity);

    // Refuse if any non-deleted, non-ended session for this workspace
    // already exists within the recent window. Catches BOTH:
    //   (a) sessions where `markCallStarted` already ran (callStartedAt
    //       set), and
    //   (b) freshly-created ad-hoc sessions that haven't been joined
    //       yet (callStartedAt undefined) — important because the
    //       previous guard required callStartedAt !== undefined, leaving
    //       a gap where a second `startAdhocCall` invocation (second
    //       tab, retry after network hiccup) could create a duplicate
    //       session before the first one was joined.
    // Prevents stacking two concurrent calls against the same workspace.
    const recentWindowStart = Date.now() - 4 * 60 * 60 * 1000;
    const candidates = await ctx.db
      .query("sessions")
      .withIndex("by_studentId_status_scheduledAt", (q) =>
        q
          .eq("studentId", workspace.ownerId)
          .eq("status", "scheduled")
          .gte("scheduledAt", recentWindowStart)
      )
      .order("asc")
      .take(50);

    const activeCandidate = candidates.find(
      (s) =>
        s.instructorId === workspace.instructorId &&
        (s.workspaceId === undefined || s.workspaceId === workspace._id) &&
        s.callEndedAt === undefined &&
        s.deletedAt === undefined &&
        // Only block sessions that were actually started OR ad-hoc
        // sessions that haven't been joined yet (guards the
        // creation-to-join race for ad-hoc specifically). Never-
        // started scheduled sessions (e.g., a student no-showed) must
        // NOT block a new ad-hoc catch-up call — the instructor
        // should be able to reach out after the missed session.
        (s.callStartedAt !== undefined || s.isAdhoc === true)
    );
    if (activeCandidate) {
      // Self-heal: a stale ad-hoc row with no Daily room and no
      // joined participants means a previous `startAdhocCall` crashed
      // after the row insert but before `setVideoRoom`, AND the
      // route's `deleteOrphanedAdhocSession` cleanup also failed.
      // Without this, the active-candidate guard would block the
      // instructor's retry for up to 4 hours (the `historyStart`
      // window). Safe to delete inline because:
      //   - `isAdhoc === true` (never touches scheduled rows)
      //   - `videoRoomName === undefined` (no Daily room to leak —
      //     nothing else can be holding a reference)
      //   - `callStartedAt === undefined` (nobody is in a call —
      //     never deletes an in-progress row)
      //   - `deletedAt === undefined` (no double-delete)
      //   - caller is already verified as the workspace's instructor
      //     earlier in this handler
      if (
        activeCandidate.isAdhoc === true &&
        activeCandidate.videoRoomName === undefined &&
        activeCandidate.callStartedAt === undefined
      ) {
        await ctx.db.delete(activeCandidate._id);
      } else {
        throw new ConvexError({
          code: "VIDEO_FORBIDDEN_CALL_ACTIVE",
          message: "Forbidden: another call is already active in this workspace",
        });
      }
    }

    const sessionId = await ctx.db.insert("sessions", {
      instructorId: workspace.instructorId,
      studentId: workspace.ownerId,
      workspaceId: workspace._id,
      sessionPackId: undefined,
      scheduledAt: Date.now(),
      status: "scheduled",
      recordingConsent: args.recordingConsent,
      // PR #4a: record the starter's per-party consent. The other
      // party's field stays undefined until they join and record their
      // choice. The combined value is updated atomically by recordConsent.
      instructorRecordingConsent: isInstructor
        ? args.recordingConsent
        : undefined,
      studentRecordingConsent: isOwner ? args.recordingConsent : undefined,
      isAdhoc: true,
    });

    return { sessionId };
  },
});

/**
 * Records a participant's recording consent on a session. Either
 * party on the session (instructor OR student) may call this.
 *
 * PR #4a: per-party consent tracking. Each call writes to the
 * caller's own field (`instructorRecordingConsent` or
 * `studentRecordingConsent`) and recomputes the combined
 * `recordingConsent` as `instructor && student`. The combined value
 * flips to `false` if EITHER party declines — matching the plan's
 * "If either party declines consent, the call proceeds without
 * recording" semantic
 * (`docs/plans/video-calling.md:343`).
 *
 * Returns `needsRoomPatch: true` when the combined consent now
 * differs from the snapshot `roomRecordingEnabled` (Daily's current
 * `enable_recording`). The caller (consent route) uses this flag to
 * trigger `syncRoomRecording`, which PATCHes Daily to reconcile.
 *
 * Authorization matches `endCall`/`markCallStarted` (PR #2/3): the
 * caller must be the session's instructor (matched via
 * `instructor.userId === identity.subject`) or the
 * session's student (`session.studentId === identity.subject`).
 */
export const recordConsent = mutation({
  args: {
    sessionId: v.id("sessions"),
    consent: v.boolean(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    recordingConsent: boolean;
    changed: boolean;
    needsRoomPatch: boolean;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isStudent = identity.subject === session.studentId;

    if (!isInstructor && !isStudent) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message: "Forbidden: only session participants can record consent",
      });
    }

    // Treat an unanswered party as "not yet declined" rather than
    // `false`. Rationale: the ad-hoc flow sets
    // `instructorRecordingConsent` at `startAdhocCall` time but the
    // student's field stays `undefined` until they join and go
    // through the consent modal. Coercing `undefined` to `false`
    // would flip the combined value to `false` on the instructor's
    // first re-confirm (before the student has answered), disabling
    // Daily recording even though nobody actually declined. Using
    // `?? true` preserves the "either party declines" semantic
    // while keeping early responses from prematurely disabling
    // recording.
    const updatedInstructorConsent = isInstructor
      ? args.consent
      : (session.instructorRecordingConsent ?? true);
    const updatedStudentConsent = isStudent
      ? args.consent
      : (session.studentRecordingConsent ?? true);
    const combined = updatedInstructorConsent && updatedStudentConsent;

    const changed =
      combined !== session.recordingConsent ||
      (isInstructor &&
        session.instructorRecordingConsent !== args.consent) ||
      (isStudent && session.studentRecordingConsent !== args.consent);

    await ctx.db.patch(args.sessionId, {
      instructorRecordingConsent: updatedInstructorConsent,
      studentRecordingConsent: updatedStudentConsent,
      recordingConsent: combined,
    });

    return {
      recordingConsent: combined,
      changed,
      // Drift is real only when there's a room AND the snapshot
      // disagrees with the new combined value.
      needsRoomPatch:
        session.videoRoomName !== undefined &&
        session.roomRecordingEnabled !== undefined &&
        session.roomRecordingEnabled !== combined,
    };
  },
});

/**
 * Cleanup helper for `POST /api/video/start-adhoc`. If the route
 * successfully creates a session via `startAdhocCall` but then fails
 * to provision the Daily room (network error, Daily 5xx, etc.), the
 * session row exists with no `videoRoomName` and would otherwise show
 * up to the student as a phantom upcoming session.
 *
 * This mutation deletes the orphaned session row. Safety:
 *   - Caller must be the session's instructor (same auth as
 *     `startAdhocCall`).
 *   - Session must be `isAdhoc: true` (never deletes scheduled
 *     sessions — those have other cleanup paths via `endCall`).
 *   - Session must NOT have a `videoRoomName` set (otherwise the
 *     Daily room is real and the session should not be deleted).
 *   - Session must NOT be `deletedAt` (already cleaned up — no-op).
 *
 * Returns `{ deleted: true }` on success. No-ops (returns
 * `{ deleted: false }`) if any precondition fails — idempotent so the
 * route can call it without checking the result.
 */
export const deleteOrphanedAdhocSession = mutation({
  args: {
    sessionId: v.id("sessions"),
  },
  handler: async (
    ctx,
    args
  ): Promise<{ deleted: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return { deleted: false };
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      return { deleted: false };
    }
    if (!session.isAdhoc) {
      return { deleted: false };
    }
    if (session.videoRoomName !== undefined) {
      return { deleted: false };
    }
    if (session.deletedAt !== undefined) {
      return { deleted: false };
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor = instructor !== null && instructor.userId === identity.subject;
    const isOwner = session.studentId === identity.subject;
    if (!isInstructor && !isOwner) {
      return { deleted: false };
    }

    await ctx.db.delete(args.sessionId);
    return { deleted: true };
  },
});

/**
 * Reconciles the Daily room's `enable_recording` setting with the
 * session's current `recordingConsent`. Called by the consent route
 * when `recordConsent` returns `needsRoomPatch: true` (i.e., a late
 * consent change would flip the recording setting).
 *
 * Pure read: returns the PATCH payload so the route can perform the
 * Daily REST call. The snapshot is written by `confirmRoomRecording`
 * AFTER the PATCH succeeds — this ensures the drift detector in
 * `recordConsent` keeps working if a Daily PATCH fails (otherwise
 * we'd permanently mark the snapshot as "in sync" while Daily is
 * actually out of sync).
 *
 * Classified as a query (not a mutation) because it performs no
 * writes — Convex mutations hold an OCC write lock and are billed
 * differently, neither of which applies to a pure read.
 *
 * Auth: instructor OR student on the session (same as `recordConsent`).
 *
 * Idempotent: if the snapshot already equals the desired value,
 * returns `{ needsPatch: false }` so the caller skips the Daily REST
 * call entirely.
 */
export const syncRoomRecording = query({
  args: {
    sessionId: v.id("sessions"),
    enableRecording: v.boolean(),
  },
  handler: async (
    ctx,
    args
  ): Promise<{
    needsPatch: boolean;
    enableRecording: boolean;
    videoRoomName: string | null;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isStudent = identity.subject === session.studentId;

    if (!isInstructor && !isStudent) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message: "Forbidden: only session participants can sync recording",
      });
    }

    if (session.videoRoomName === undefined) {
      return {
        needsPatch: false,
        enableRecording: args.enableRecording,
        videoRoomName: null,
      };
    }

    if (session.roomRecordingEnabled === args.enableRecording) {
      return {
        needsPatch: false,
        enableRecording: args.enableRecording,
        videoRoomName: session.videoRoomName,
      };
    }

    return {
      needsPatch: true,
      enableRecording: args.enableRecording,
      videoRoomName: session.videoRoomName,
    };
  },
});

/**
 * Persists the `roomRecordingEnabled` snapshot AFTER a successful
 * Daily PATCH (driven by `syncRoomRecording` + the route's PATCH
 * call). The split exists so that a failed PATCH leaves the snapshot
 * unchanged — keeping the drift detector in `recordConsent` armed for
 * the next consent submission.
 *
 * Auth: instructor OR student on the session (same as `syncRoomRecording`).
 *
 * Idempotent: writing the same value twice is a no-op.
 */
export const confirmRoomRecording = mutation({
  args: {
    sessionId: v.id("sessions"),
    enableRecording: v.boolean(),
  },  handler: async (
    ctx,
    args
  ): Promise<{ updated: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    const isInstructor =
      instructor !== null && instructor.userId === identity.subject;
    const isStudent = identity.subject === session.studentId;

    if (!isInstructor && !isStudent) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_PARTICIPANT",
        message: "Forbidden: only session participants can confirm recording sync",
      });
    }

    if (session.roomRecordingEnabled === args.enableRecording) {
      return { updated: false };
    }

    await ctx.db.patch(args.sessionId, {
      roomRecordingEnabled: args.enableRecording,
    });
    return { updated: true };
  },
});

/**
 * How long a pending mid-call recording start may sit unconfirmed
 * before another attempt can take it over. Must mirror
 * `RECORDING_START_PENDING_TTL_MS` in
 * `apps/platform/lib/video/constants.ts`.
 */
const RECORDING_START_PENDING_TTL_MS = 60_000;

/**
 * Tech Queue id 34: two-phase claim for the single mid-call recording
 * start on a session.
 *
 * Phase 1 (this mutation) writes `recordingStartClaimedAt` before the
 * client calls Daily. Convex serializes mutations, so concurrent
 * tabs/reloads cannot both start. Because the claim is only *pending*,
 * a lost HTTP response (client never receives `startedAt`) is
 * recoverable: after `RECORDING_START_PENDING_TTL_MS` a later request
 * may take the claim over instead of being blocked forever.
 *
 * Phase 2 (`confirmRecordingStarted`, called on Daily's
 * `recording-started` event) promotes the pending claim to the
 * permanent `recordingStartedAt`, which survives reloads/reconnects and
 * enforces "one recording per session" for the rest of the call.
 *
 * Auth: instructor only. Students must not be able to start a cloud
 * recording even though they can record consent.
 */
export const markRecordingStarted = mutation({
  args: { sessionId: v.id("sessions") },
  handler: async (
    ctx,
    args
  ): Promise<{
    startedAt: number;
    alreadyStarted: boolean;
    pending: boolean;
  }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "VIDEO_SESSION_NOT_FOUND",
        message: "Session not found",
      });
    }

    const instructor = await ctx.db.get(session.instructorId);
    if (!instructor || instructor.userId !== identity.subject) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_INSTRUCTOR",
        message: "Forbidden: only the session's instructor can start recording",
      });
    }

    if (session.callEndedAt !== undefined) {
      throw new ConvexError({
        code: "VIDEO_CALL_ENDED",
        message: "This call has already ended",
      });
    }

    if (session.recordingStartedAt !== undefined) {
      return {
        startedAt: session.recordingStartedAt,
        alreadyStarted: true,
        pending: false,
      };
    }

    // Recheck consent at claim time. The route read consent before
    // PATCHing the Daily room; a student decline can land in between
    // (the consent route updates this same row). Without this check the
    // room could be left recording-enabled against a fresh decline.
    if (session.recordingConsent !== true) {
      throw new ConvexError({
        code: "VIDEO_RECORDING_CONSENT_REQUIRED",
        message:
          "Recording needs both participants' consent. Your student has not consented to recording.",
      });
    }

    const now = Date.now();
    const claimedAt = session.recordingStartClaimedAt;
    if (
      claimedAt !== undefined &&
      now - claimedAt < RECORDING_START_PENDING_TTL_MS
    ) {
      return { startedAt: claimedAt, alreadyStarted: false, pending: true };
    }

    await ctx.db.patch(args.sessionId, { recordingStartClaimedAt: now });
    return { startedAt: now, alreadyStarted: false, pending: false };
  },
});

/**
 * Promotes a pending claim to a confirmed mid-call recording start.
 * Called by `POST /api/video/recording/[sessionId]/start/confirm` when
 * Daily emits `recording-started`. Idempotent for the same timestamp;
 * refuses a timestamp that belongs to a different (taken-over) claim.
 */
export const confirmRecordingStarted = mutation({
  args: {
    sessionId: v.id("sessions"),
    startedAt: v.number(),
    // Auto-started recordings (instructor token carries
    // `start_cloud_recording`) never go through `markRecordingStarted`,
    // so there is no pending claim to match. The instructor's client
    // adopts Daily's `recording-started`/live state once to persist the
    // permanent one-recording marker, which keeps a reload/rejoin from
    // auto-starting a second recording after a stop.
    autoStarted: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ confirmed: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      return { confirmed: false };
    }

    const instructor = await ctx.db.get(session.instructorId);
    if (!instructor || instructor.userId !== identity.subject) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_INSTRUCTOR",
        message:
          "Forbidden: only the session's instructor can confirm a recording start",
      });
    }

    if (session.recordingStartedAt !== undefined) {
      if (args.autoStarted) {
        // Adoption is idempotent across tabs/reloads once a marker exists.
        return { confirmed: true };
      }
      return { confirmed: session.recordingStartedAt === args.startedAt };
    }

    if (args.autoStarted) {
      if (session.callEndedAt !== undefined) {
        return { confirmed: false };
      }
      // Do not race an explicit mid-call start claim. The claim's own
      // confirmation path promotes it once Daily fires recording-started.
      if (session.recordingStartClaimedAt !== undefined) {
        return { confirmed: false };
      }
      // Bound the client-supplied marker timestamp to the present so a
      // stale/buggy client cannot write an arbitrary permanent value.
      const now = Date.now();
      if (
        !Number.isFinite(args.startedAt) ||
        args.startedAt < now - 5 * 60_000 ||
        args.startedAt > now + 60_000
      ) {
        return { confirmed: false };
      }
      await ctx.db.patch(args.sessionId, {
        recordingStartedAt: args.startedAt,
      });
      return { confirmed: true };
    }

    if (session.recordingStartClaimedAt !== args.startedAt) {
      return { confirmed: false };
    }

    await ctx.db.patch(args.sessionId, {
      recordingStartedAt: args.startedAt,
      recordingStartClaimedAt: undefined,
    });
    return { confirmed: true };
  },
});

/**
 * Releases a pending claim when Daily reported an error or the client
 * watchdog expired, so the instructor can retry. Only clears the exact
 * pending claim (`startedAt` must match) and never clears a confirmed
 * recording — an error after `recording-started` must not reopen the
 * one-start gate.
 */
export const releaseRecordingStart = mutation({
  args: {
    sessionId: v.id("sessions"),
    startedAt: v.number(),
  },
  handler: async (ctx, args): Promise<{ released: boolean }> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "VIDEO_UNAUTHORIZED",
        message: "Unauthorized",
      });
    }

    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      return { released: false };
    }

    const instructor = await ctx.db.get(session.instructorId);
    if (!instructor || instructor.userId !== identity.subject) {
      throw new ConvexError({
        code: "VIDEO_FORBIDDEN_NOT_INSTRUCTOR",
        message:
          "Forbidden: only the session's instructor can release a recording start",
      });
    }

    if (session.recordingStartedAt !== undefined) {
      return { released: false };
    }

    if (session.recordingStartClaimedAt !== args.startedAt) {
      return { released: false };
    }

    await ctx.db.patch(args.sessionId, { recordingStartClaimedAt: undefined });
    return { released: true };
  },
});
