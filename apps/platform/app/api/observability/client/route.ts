import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isActiveUser } from "@/lib/auth-helpers";

import { reportError } from "@/lib/observability";
import { protectWithRateLimit } from "@/lib/ratelimit";

/**
 * POST /api/observability/client
 *
 * Browser-side `reportError` / `reportInfo` calls cannot read the
 * server-only AXIOM_TOKEN, so they POST here and this route re-emits the
 * event server-side. The endpoint is deliberately narrow:
 *
 *   - authenticated (the call UI is always behind Clerk),
 *   - rate limited per IP,
 *   - source allowlist limited to the video-call namespace,
 *   - flat string/number/boolean context only, 8 KB body cap.
 *
 * Without this, client call failures (including the Dec 11 screenshare
 * block) never reached Axiom.
 */

// Authenticated + rate limited, but a provider error can carry a nested
// `data`/`response` object plus a stack. 32 KB keeps real diagnostics while
// still bounding the endpoint.
const MAX_BODY_BYTES = 32 * 1024;

// The sender includes `errorToContext(error)` fields such as a nested
// provider `data` object and a stack, so the route cannot require flat
// values. `reportError` re-serializes and redacts at depth on the server.
const contextValueSchema = z.record(z.string(), z.unknown());

// Every client-side reporter in the call UI lives in one of these
// namespaces (including videoCallProvider and the call components). An
// authenticated user must not be able to spoof a server source such as
// `webhooks/stripe`, so the allowlist stays explicit.
const CLIENT_SOURCE_PATTERN =
  /^(?:(?:useVideoCall|video-call|videoCall|videoCallProvider|useMidCallRecording|CallStatusPill|RecordingConsentNotice|WaitingRoom)\.[A-Za-z0-9_.:-]+|StartAdhocButton)$/;

const bodySchema = z.object({
  source: z.string().min(1).max(120).regex(CLIENT_SOURCE_PATTERN),
  message: z.string().min(1).max(500),
  level: z.enum(["debug", "info", "warn", "error"]).default("error"),
  timestamp: z.string().max(40).optional(),
  requestId: z.string().max(160).optional(),
  releaseSha: z.string().max(160).optional(),
  "$app_version": z.string().max(160).optional(),
  context: contextValueSchema.optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  const limited = await protectWithRateLimit(request, { policy: "default" });
  if (limited) return limited;

  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await isActiveUser(userId))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  const raw = await request.text().catch(() => "");
  // `raw.length` is UTF-16 code units; measure UTF-8 bytes instead.
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  }

  const { source, message, level, timestamp, context } = parsed.data;
  const error = new Error(message);
  error.name =
    typeof context?.errorName === "string" ? context.errorName : "ClientCallFailure";

  // Do not let a JSON key mutate the object prototype.
  const safeContext = Object.fromEntries(
    Object.entries(context ?? {}).filter(
      ([key]) => key !== "__proto__" && key !== "constructor" && key !== "prototype"
    )
  );

  await reportError({
    source,
    error,
    level,
    message,
    requestId: parsed.data.requestId,
    releaseSha: parsed.data.releaseSha,
    appVersion: parsed.data["$app_version"],
    context: {
      ...safeContext,
      clientReported: true,
      clientTimestamp: timestamp ?? null,
    },
  });

  return new NextResponse(null, { status: 204 });
}
