import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { fetchMutation } from "convex/nextjs";
import { ConvexError } from "convex/values";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { convexIdSchema } from "@/lib/validators";
import { reportError } from "@/lib/observability";
import { isActiveUser } from "@/lib/auth-helpers";

export const runtime = "nodejs";

const confirmSchema = z.object({
  startedAt: z.number().int().nonnegative(),
  autoStarted: z.boolean().optional(),
});

/**
 * POST /api/video/recording/[sessionId]/start/confirm
 *
 * Promotes a pending mid-call recording-start claim to the permanent
 * `recordingStartedAt` after Daily emits `recording-started`. This is
 * the second phase of the Tech Queue id 34 claim:
 *
 *   - the start route writes `recordingStartClaimedAt` (pending);
 *   - a lost response can be taken over after the pending TTL, so a
 *     transient failure cannot brick recording for the rest of the call;
 *   - only a Daily confirmation writes `recordingStartedAt`, which
 *     survives reloads and closes the one-start gate permanently.
 *
 * Idempotent for the same `startedAt`; returns `confirmed: false` when
 * the claim was taken over or already released. Instructor-only, same
 * as the start route.
 *
 * `autoStarted: true` adopts a recording Daily started from the
 * instructor's token (no pending claim) and persists the same permanent
 * `recordingStartedAt` marker. This prevents a reload/rejoin after a
 * stop from auto-starting a second recording for the same session.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
): Promise<NextResponse> {
  try {
    const clerkAuth = await auth();
    if (!clerkAuth.userId) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!(await isActiveUser(clerkAuth.userId))) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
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

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }
    const parsed = confirmSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const mutationArgs: {
      sessionId: Id<"sessions">;
      startedAt: number;
      autoStarted?: boolean;
    } = {
      sessionId: parsedSessionId.data as Id<"sessions">,
      startedAt: parsed.data.startedAt,
    };
    if (parsed.data.autoStarted === true) {
      mutationArgs.autoStarted = true;
    }
    const result = await fetchMutation(
      api.sessions.confirmRecordingStarted,
      mutationArgs,
      { token }
    );

    return NextResponse.json({ confirmed: result.confirmed });
  } catch (err) {
    if (err instanceof ConvexError && typeof err.data === "object" && err.data) {
      const code = (err.data as { code?: unknown }).code;
      if (code === "VIDEO_FORBIDDEN_NOT_INSTRUCTOR") {
        return NextResponse.json(
          { error: "Only the session's instructor can confirm a recording start" },
          { status: 403 }
        );
      }
      if (code === "VIDEO_UNAUTHORIZED") {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }
    await reportError({
      source: "api/video/recording/start/confirm",
      error: err,
      message:
        "Unexpected error in POST /api/video/recording/[sessionId]/start/confirm",
      level: "error",
    });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
