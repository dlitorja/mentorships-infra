import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { convexIdSchema } from "@/lib/validators";
import { DailyApiError, patchDailyRoomProperties } from "@/lib/daily";
import { RECORDING_START_PENDING_TTL_MS } from "@/lib/video/constants";
import { reportError } from "@/lib/observability";

export const runtime = "nodejs";

type RecordingStartConvexErrorCode =
  | "VIDEO_UNAUTHORIZED"
  | "VIDEO_SESSION_NOT_FOUND"
  | "VIDEO_FORBIDDEN_NOT_INSTRUCTOR"
  | "VIDEO_CALL_ENDED"
  | "VIDEO_RECORDING_CONSENT_REQUIRED";

function getRecordingStartConvexErrorCode(
  error: unknown
): RecordingStartConvexErrorCode | null {
  if (
    error instanceof ConvexError &&
    typeof error.data === "object" &&
    error.data !== null
  ) {
    const code = (error.data as { code?: unknown }).code;
    if (
      code === "VIDEO_UNAUTHORIZED" ||
      code === "VIDEO_SESSION_NOT_FOUND" ||
      code === "VIDEO_FORBIDDEN_NOT_INSTRUCTOR" ||
      code === "VIDEO_CALL_ENDED" ||
      code === "VIDEO_RECORDING_CONSENT_REQUIRED"
    ) {
      return code;
    }
  }
  return null;
}

/**
 * POST /api/video/recording/[sessionId]/start
 *
 * Prepares a live call for mid-call cloud recording (Tech Queue id 34).
 *
 * Recording was previously decided only before/at join: the instructor
 * token carries `start_cloud_recording` when the room was created with
 * consent. If the instructor chose not to record at join, there was no
 * way to turn it on later — Daily's client `startRecording()` refuses
 * unless the room has `enable_recording: "cloud"`, and only the room
 * owner (the instructor token) may start it.
 *
 * This route performs the server-side prerequisites:
 *   1. authorize the caller as the session's instructor;
 *   2. verify the call is live (started, not ended, room provisioned);
 *   3. verify the combined recording consent is still `true` — the
 *      client calls `POST /api/video/consent/[sessionId]` first, which
 *      records the instructor's consent and returns the combined value;
 *   4. PATCH the Daily room to `enable_recording: "cloud"`;
 *   5. persist the `roomRecordingEnabled` snapshot via
 *      `confirmRoomRecording` (best-effort — a failure here leaves the
 *      drift detector armed and does not fail the start).
 *
 * The client then calls Daily's `startRecording({ type: "cloud" })`.
 * We deliberately do not start the recording from the server: Daily's
 * client API is the documented path for an owner already in the room,
 * and it keeps the "who started it" attribution in Daily's events.
 *
 * Scope note: this powers a one-way "start recording mid-call" action.
 * Stopping/restarting and multiple recordings per session remain out of
 * scope; the data model keeps one recording per session.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
): Promise<NextResponse> {
  try {
    const clerkAuth = await auth();
    if (!clerkAuth.userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    const token = await clerkAuth.getToken({ template: "convex" });
    if (!token) {
      return NextResponse.json(
        { error: "Failed to acquire auth token" },
        { status: 401 }
      );
    }

    const { sessionId } = await params;
    const parsedSessionId = convexIdSchema.safeParse(sessionId);
    if (!parsedSessionId.success) {
      return NextResponse.json(
        { error: "Invalid sessionId format" },
        { status: 400 }
      );
    }
    const sessionIdTyped = parsedSessionId.data as Id<"sessions">;

    const participant = await fetchQuery(
      api.workspaces.getSessionParticipantForRecording,
      { sessionId: sessionIdTyped },
      { token }
    );
    if (!participant) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    if (participant.role !== "instructor") {
      return NextResponse.json(
        {
          error: "Only the session's instructor can start recording",
          code: "VIDEO_RECORDING_INSTRUCTOR_ONLY",
        },
        { status: 403 }
      );
    }

    const session = await fetchQuery(
      api.sessions.getSessionById,
      { id: sessionIdTyped },
      { token }
    );
    if (!session || session.deletedAt !== undefined) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    if (session.callEndedAt !== undefined) {
      return NextResponse.json(
        { error: "This call has already ended", code: "VIDEO_CALL_ENDED" },
        { status: 409 }
      );
    }
    if (session.callStartedAt === undefined) {
      return NextResponse.json(
        {
          error: "The call has not started yet",
          code: "VIDEO_CALL_NOT_STARTED",
        },
        { status: 409 }
      );
    }
    if (session.videoRoomName === undefined) {
      return NextResponse.json(
        {
          error: "The call room is not ready yet",
          code: "VIDEO_ROOM_NOT_READY",
        },
        { status: 409 }
      );
    }
    if (session.recordingConsent !== true) {
      return NextResponse.json(
        {
          error:
            "Recording needs both participants' consent. Your student has not consented to recording.",
          code: "VIDEO_RECORDING_CONSENT_REQUIRED",
        },
        { status: 409 }
      );
    }

    // Enable the room first. This is idempotent, and doing it before
    // the claim means a Daily failure cannot burn the one allowed
    // start.
    try {
      await patchDailyRoomProperties(session.videoRoomName, {
        enable_recording: "cloud",
      });
    } catch (err) {
      const message =
        err instanceof DailyApiError
          ? err.info ?? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      await reportError({
        source: "api/video/recording/start",
        error: err instanceof Error ? err : new Error(message),
        message: "Failed to enable Daily room recording for mid-call start",
        level: "error",
        context: {
          sessionId: sessionIdTyped,
          roomName: session.videoRoomName,
          statusCode: err instanceof DailyApiError ? err.statusCode : undefined,
        },
      });
      return NextResponse.json(
        {
          error: "Failed to enable recording on the call",
          code: "VIDEO_RECORDING_ROOM_PATCH_FAILED",
          details: message,
        },
        { status: 502 }
      );
    }

    // Claim the single start. Convex serializes mutations, so
    // concurrent tabs/reloads cannot both proceed; the loser gets 409
    // before its client ever calls Daily's `startRecording()`. The
    // claim is released by the client (release route) when Daily fails
    // to confirm the start, so a retry still works.
    let claim: {
      startedAt: number;
      alreadyStarted: boolean;
      pending: boolean;
    };
    try {
      claim = await fetchMutation(
        api.sessions.markRecordingStarted,
        { sessionId: sessionIdTyped },
        { token }
      );
    } catch (err) {
      const code = getRecordingStartConvexErrorCode(err);
      if (code === "VIDEO_FORBIDDEN_NOT_INSTRUCTOR") {
        return NextResponse.json(
          {
            error: "Only the session's instructor can start recording",
            code: "VIDEO_RECORDING_INSTRUCTOR_ONLY",
          },
          { status: 403 }
        );
      }
      if (code === "VIDEO_CALL_ENDED") {
        return NextResponse.json(
          { error: "This call has already ended", code: "VIDEO_CALL_ENDED" },
          { status: 409 }
        );
      }
      if (code === "VIDEO_RECORDING_CONSENT_REQUIRED") {
        // Consent changed between the pre-check and the claim (the
        // student declined). Undo our room change so recording cannot
        // start after the decline; the consent route may also PATCH
        // this, but this keeps the room consistent even if that write
        // raced us.
        try {
          await patchDailyRoomProperties(session.videoRoomName, {
            enable_recording: false,
          });
        } catch (patchErr) {
          await reportError({
            source: "api/video/recording/start",
            error:
              patchErr instanceof Error
                ? patchErr
                : new Error(String(patchErr)),
            message:
              "Failed to disable Daily room recording after a consent decline",
            level: "warn",
            context: {
              sessionId: sessionIdTyped,
              roomName: session.videoRoomName,
            },
          });
        }
        return NextResponse.json(
          {
            error:
              "Recording needs both participants' consent. Your student has not consented to recording.",
            code: "VIDEO_RECORDING_CONSENT_REQUIRED",
          },
          { status: 409 }
        );
      }
      if (code === "VIDEO_SESSION_NOT_FOUND") {
        return NextResponse.json(
          { error: "Session not found" },
          { status: 404 }
        );
      }
      if (code === "VIDEO_UNAUTHORIZED") {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
      throw err;
    }
    if (claim.alreadyStarted) {
      return NextResponse.json(
        {
          error: "Recording was already started for this call",
          code: "VIDEO_RECORDING_ALREADY_STARTED",
        },
        { status: 409 }
      );
    }
    if (claim.pending) {
      return NextResponse.json(
        {
          error:
            "A recording start is already in progress. Please wait a moment and try again.",
          code: "VIDEO_RECORDING_START_PENDING",
          retryAfterMs: RECORDING_START_PENDING_TTL_MS,
        },
        { status: 409 }
      );
    }

    // Best-effort snapshot update. The Daily PATCH already succeeded, so
    // a Convex hiccup must not turn a working recording start into an
    // error response; `recordConsent` will reconcile on the next change.
    try {
      await fetchMutation(
        api.sessions.confirmRoomRecording,
        { sessionId: sessionIdTyped, enableRecording: true },
        { token }
      );
    } catch (err) {
      await reportError({
        source: "api/video/recording/start",
        error: err instanceof Error ? err : new Error(String(err)),
        message:
          "Failed to persist roomRecordingEnabled after mid-call recording start",
        level: "warn",
        context: { sessionId: sessionIdTyped },
      });
    }

    return NextResponse.json({
      roomName: session.videoRoomName,
      recordingEnabled: true,
      recordingStartedAt: claim.startedAt,
    });
  } catch (error) {
    await reportError({
      source: "api/video/recording/start",
      error,
      message: "Unexpected error in POST /api/video/recording/[sessionId]/start",
      level: "error",
    });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
