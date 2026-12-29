import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Id } from "@/convex/_generated/dataModel";
import { api } from "@/convex/_generated/api";
import { isUnauthorizedError } from "@/lib/errors";
import { decryptInstructorRefreshToken } from "@/lib/crypto";
import { fetchInstructorGoogleCredentials } from "@/lib/google-credentials";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { inngest } from "@/inngest/client";
import { getGoogleCalendarClient } from "@/lib/google";
import {
  SESSION_CHANGE_CUTOFF_ERROR_CODE,
  SESSION_CHANGE_CUTOFF_MESSAGE,
  isSessionChangeCutoffBlockedResult,
  isSessionChangeCutoffError,
} from "@/lib/neetocal/session-change-cutoff";

const updateSessionSchema = z.object({
  status: z.enum(["scheduled", "completed", "canceled", "no_show"]).optional(),
  notes: z.string().optional(),
});

/**
 * PATCH /api/instructor/sessions/[sessionId]
 * Allows an instructor to update a session's status or notes.
 * Emails the student and cleans up calendar events when a session is canceled.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
): Promise<NextResponse> {
  try {
    const user = await requireRoleForApi("instructor");
    const convex = await getAuthenticatedConvexClient();

    const instructor = await convex.query(api.instructors.getInstructorByUserId, {
      userId: user.id,
    });

    if (!instructor) {
      return NextResponse.json(
        { error: "Instructor profile not found" },
        { status: 404 }
      );
    }

    const { sessionId } = await params;
    const session = await convex.query(api.sessions.getSessionById, {
      id: sessionId as Id<"sessions">,
    });

    if (!session) {
      return NextResponse.json(
        { error: "Session not found" },
        { status: 404 }
      );
    }

    if (session.instructorId !== instructor._id) {
      return NextResponse.json(
        { error: "Unauthorized: Session does not belong to this instructor" },
        { status: 403 }
      );
    }

    const body = await request.json();
    const validatedData = updateSessionSchema.parse(body);

    const updateData: {
      status?: "scheduled" | "completed" | "canceled" | "no_show";
      notes?: string;
      completedAt?: number;
      canceledAt?: number;
    } = {};

    if (validatedData.status) {
      updateData.status = validatedData.status;

      if (validatedData.status === "completed") {
        updateData.completedAt = Date.now();
      } else if (validatedData.status === "canceled") {
        updateData.canceledAt = Date.now();
      } else if (validatedData.status === "no_show") {
        updateData.completedAt = Date.now();
      }
    }

    if (validatedData.notes !== undefined) {
      updateData.notes = validatedData.notes;
    }

    const updatedSession = await convex.mutation(api.sessions.updateSession, {
      id: sessionId as Id<"sessions">,
      ...updateData,
    });
    if (isSessionChangeCutoffBlockedResult(updatedSession)) {
      return NextResponse.json(
        { error: SESSION_CHANGE_CUTOFF_MESSAGE, code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
        { status: 409 }
      );
    }

    if (validatedData.status === "canceled") {
      try {
        await inngest.send({
          name: "session/cancelled-email",
          data: {
            sessionId,
            sessionPackId: session.sessionPackId,
            studentId: session.studentId,
            instructorId: session.instructorId,
            scheduledAt: session.scheduledAt,
            cancelledBy: "instructor" as const,
          },
        });
      } catch (sendError) {
        console.error("Failed to enqueue cancellation email:", sendError, {
          sessionId,
          sessionPackId: session.sessionPackId,
          studentId: session.studentId,
          instructorId: session.instructorId,
          scheduledAt: session.scheduledAt,
        });
      }

      if (session.googleCalendarEventId) {
        const instructorDoc = await convex.query(api.instructors.getInstructorById, {
          id: session.instructorId,
        });

        if (!instructorDoc) {
          console.error("Instructor not found for calendar cleanup");
        } else {
          // Best-effort: a credential-fetch failure must not fail the
          // session update that already succeeded.
          try {
            // The refresh token is not part of the public instructor query;
            // fetch it through the CONVEX_HTTP_KEY-gated server endpoint.
            const credentials = await fetchInstructorGoogleCredentials(
              session.instructorId
            );
            const decryptedToken = credentials
              ? decryptInstructorRefreshToken(credentials)
              : null;
            if (decryptedToken) {
              const calendar = await getGoogleCalendarClient(decryptedToken);
              const calendarId = instructorDoc.googleCalendarId || "primary";
              await calendar.events.delete({
                calendarId,
                eventId: session.googleCalendarEventId,
              });
            }
          } catch (calendarError) {
            console.error("Failed to delete Google Calendar event:", calendarError);
          }
        }
      }
    }

    return NextResponse.json({
      success: true,
      session: updatedSession,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json(
        { error: "Invalid request data", details: error.issues },
        { status: 400 }
      );
    }

    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isSessionChangeCutoffError(error)) {
      return NextResponse.json(
        { error: SESSION_CHANGE_CUTOFF_MESSAGE, code: SESSION_CHANGE_CUTOFF_ERROR_CODE },
        { status: 409 }
      );
    }

    console.error("Error updating session:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
