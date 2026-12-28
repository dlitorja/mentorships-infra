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

const releaseSchema = z.object({
  startedAt: z.number().int().nonnegative(),
});

/**
 * POST /api/video/recording/[sessionId]/start/release
 *
 * Releases a `markRecordingStarted` claim when Daily did not actually
 * start the recording (client `recording-error`, or no
 * `recording-started` event inside the watchdog window). Without this,
 * the one-start claim added for Tech Queue id 34 would permanently
 * block a retry after a transient Daily failure.
 *
 * The mutation only clears the exact `startedAt` claim created by this
 * request, so a concurrent/reloaded caller's newer claim is never
 * removed. Instructor-only, same as the start route.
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
    const parsed = releaseSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const result = await fetchMutation(
      api.sessions.releaseRecordingStart,
      {
        sessionId: parsedSessionId.data as Id<"sessions">,
        startedAt: parsed.data.startedAt,
      },
      { token }
    );

    return NextResponse.json({ released: result.released });
  } catch (err) {
    if (err instanceof ConvexError && typeof err.data === "object" && err.data) {
      const code = (err.data as { code?: unknown }).code;
      if (code === "VIDEO_FORBIDDEN_NOT_INSTRUCTOR") {
        return NextResponse.json(
          { error: "Only the session's instructor can release a recording start" },
          { status: 403 }
        );
      }
      if (code === "VIDEO_UNAUTHORIZED") {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }
    await reportError({
      source: "api/video/recording/start/release",
      error: err,
      message:
        "Unexpected error in POST /api/video/recording/[sessionId]/start/release",
      level: "error",
    });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
