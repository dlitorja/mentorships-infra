import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { tasks } from "@trigger.dev/sdk";
import type { sessionRescheduledNotifications } from "@/trigger/session-change-notifications";
import {
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
  isSessionChangeCutoffBlockedResult,
  isSessionChangeCutoffError,
} from "@/lib/neetocal/session-change-cutoff";
import { shouldSendHuckleberryEmail } from "@/lib/neetocal/email-suppression";

/**
 * POST /api/sessions/[sessionId]/reschedule
 * Reschedule a session
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { id: userId } = await requireRoleForApi("instructor");
    const convex = await getAuthenticatedConvexClient();
    const { sessionId } = await params;

    const body = await req.json();
    const { newScheduledAt, suppressNotifications } = body;

    if (!newScheduledAt) {
      return NextResponse.json(
        { error: "newScheduledAt is required" },
        { status: 400 }
      );
    }

    const newScheduledAtMs = new Date(newScheduledAt).getTime();
    if (isNaN(newScheduledAtMs)) {
      return NextResponse.json(
        { error: "Invalid date format for newScheduledAt" },
        { status: 400 }
      );
    }

    if (newScheduledAtMs <= Date.now()) {
      return NextResponse.json(
        { error: "newScheduledAt must be in the future" },
        { status: 400 }
      );
    }

    const session = await convex.query(api.sessions.getSessionById, {
      id: sessionId as Id<"sessions">,
    });
    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const currentInstructor = await convex.query(api.instructors.getInstructorByUserId, {
      userId,
    });
    if (!currentInstructor || currentInstructor._id !== session.instructorId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const oldScheduledAtUtc = session.scheduledAt;

    const mutationResult = await convex.mutation(api.sessions.rescheduleSession, {
      id: session._id,
      newScheduledAt: newScheduledAtMs,
    });
    if (isSessionChangeCutoffBlockedResult(mutationResult)) {
      return NextResponse.json(
        { error: SESSION_CHANGE_CUTOFF_MESSAGE, code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
        { status: 409 }
      );
    }

    // Best-effort follow-up work after the saved mutation: a lookup or
    // notification failure must not report the already-saved reschedule as 500.
    let notificationPayload: {
      sessionId: string;
      studentEmail: string;
      studentName: string;
      instructorName: string;
      oldScheduledAtUtc: number;
      newScheduledAtUtc: number;
      studentTimeZone: string | null;
    } | null = null;
    try {
      const [instructor, studentUser] = await Promise.all([
        convex.query(api.instructors.getInstructorById, {
          id: session.instructorId,
        }),
        convex.query(api.users.getUserByClerkIdPublic, {
          userId: session.studentId,
          sessionId: session._id,
        }),
      ]);
      if (
        !suppressNotifications &&
        studentUser?.email &&
        shouldSendHuckleberryEmail(studentUser.email)
      ) {
        notificationPayload = {
          sessionId: session._id,
          studentEmail: studentUser.email,
          studentName: [studentUser.firstName, studentUser.lastName].filter(Boolean).join(" ") || studentUser.email,
          instructorName: instructor?.name || "Instructor",
          oldScheduledAtUtc,
          newScheduledAtUtc: newScheduledAtMs,
          studentTimeZone: studentUser.timeZone || null,
        };
      }
    } catch (lookupError) {
      console.error("Failed to load reschedule notification recipients:", lookupError);
    }

    if (notificationPayload) {
      try {
        await tasks.trigger<typeof sessionRescheduledNotifications>(
          "session-rescheduled-notifications",
          notificationPayload
        );
      } catch (e) {
        console.error("Failed to trigger session-rescheduled-notifications task:", e);
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "Forbidden" }, { status: 403 });
    }
    if (isSessionChangeCutoffError(error)) {
      return NextResponse.json(
        { error: SESSION_CHANGE_CUTOFF_MESSAGE, code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
        { status: 409 }
      );
    }

    console.error("Error rescheduling session:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to reschedule session" },
      { status: 500 }
    );
  }
}