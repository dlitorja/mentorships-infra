import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { tasks } from "@trigger.dev/sdk";
import type { sessionCanceledNotifications } from "@/trigger/session-change-notifications";
import {
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
  isSessionChangeCutoffBlockedResult,
  isSessionChangeCutoffError,
} from "@/lib/neetocal/session-change-cutoff";
import { shouldSendHuckleberryEmail } from "@/lib/neetocal/email-suppression";

/**
 * POST /api/sessions/[sessionId]/cancel
 * Cancel a session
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
    const { reason, suppressNotifications } = body;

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

    const mutationResult = await convex.mutation(api.sessions.cancelSession, {
      id: session._id,
      reason: reason || undefined,
    });
    if (isSessionChangeCutoffBlockedResult(mutationResult)) {
      return NextResponse.json(
        { error: SESSION_CHANGE_CUTOFF_MESSAGE, code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
        { status: 409 }
      );
    }

    // Best-effort follow-up work after the saved mutation: a lookup or
    // notification failure must not report the already-saved cancel as 500.
    let notificationPayload: {
      sessionId: string;
      studentEmail: string;
      studentName: string;
      instructorName: string;
      scheduledAtUtc: number;
      reason: string | undefined;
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
          scheduledAtUtc: session.scheduledAt,
          reason,
          studentTimeZone: studentUser.timeZone || null,
        };
      }
    } catch (lookupError) {
      console.error("Failed to load cancel notification recipients:", lookupError);
    }

    if (notificationPayload) {
      try {
        await tasks.trigger<typeof sessionCanceledNotifications>(
          "session-canceled-notifications",
          notificationPayload
        );
      } catch (e) {
        console.error("Failed to trigger session-canceled-notifications task:", e);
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

    console.error("Error canceling session:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to cancel session" },
      { status: 500 }
    );
  }
}