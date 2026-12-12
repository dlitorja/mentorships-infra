import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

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

const MAX_BODY_BYTES = 8 * 1024;

const contextValueSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.null(),
]);

const bodySchema = z.object({
  source: z
    .string()
    .min(1)
    .max(120)
    .regex(/^(useVideoCall|video-call|videoCall)\./),
  message: z.string().min(1).max(500),
  level: z.enum(["debug", "info", "warn", "error"]).default("error"),
  timestamp: z.string().max(40).optional(),
  context: z.record(z.string(), contextValueSchema).optional(),
});

export async function POST(request: NextRequest): Promise<NextResponse> {
  const limited = await protectWithRateLimit(request, { policy: "default" });
  if (limited) return limited;

  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY_BYTES) {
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

  await reportError({
    source,
    error,
    level,
    message,
    context: {
      ...(context ?? {}),
      clientReported: true,
      clientTimestamp: timestamp ?? null,
    },
  });

  return new NextResponse(null, { status: 204 });
}
