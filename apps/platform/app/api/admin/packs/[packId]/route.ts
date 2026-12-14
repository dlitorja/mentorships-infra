import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isUnauthorizedError, isForbiddenError } from "@/lib/errors";
import { auth } from "@clerk/nextjs/server";
import { dateInputToUtcMillis } from "@/lib/format-date";
import type { Id } from "@/convex/_generated/dataModel";

const updatePackSchema = z.object({
  totalSessions: z.number().int().min(0),
  remainingSessions: z.number().int().min(0),
  /** YYYY-MM-DD, or null to clear the access-review date. */
  expiresAt: z.string().nullable(),
  expectedTotalSessions: z.number().int().min(0),
  expectedRemainingSessions: z.number().int().min(0),
  expectedExpiresAt: z.number().nullable(),
  reason: z.string().trim().min(3).max(500),
});

type ConvexErrorPayload = { code?: string; message?: string };

function getConvexErrorPayload(error: unknown): ConvexErrorPayload | null {
  if (!(error instanceof Error)) return null;
  const data = (error as Error & { data?: unknown }).data;
  if (data && typeof data === "object") {
    const record = data as Record<string, unknown>;
    const code = typeof record.code === "string" ? record.code : undefined;
    const message = typeof record.message === "string" ? record.message : undefined;
    if (code || message) return { code, message };
  }
  return null;
}

function statusForConvexError(code: string | undefined): number {
  switch (code) {
    case "SESSION_PACK_EDIT_CONFLICT":
    case "SESSION_PACK_REFUNDED":
    case "SESSION_PACK_SEAT_RELEASED":
      return 409;
    case "SESSION_PACK_INVALID_VALUE":
      return 400;
    case "SESSION_PACK_REASON_REQUIRED":
    case "SESSION_PACK_REASON_TOO_LONG":
      return 422;
    default:
      return 500;
  }
}

/**
 * PATCH /api/admin/packs/[packId]
 *
 * HUC-194: admin-only edit of session-pack counts and the access-review date.
 * The Convex mutation re-checks the admin role, optimistic concurrency, and
 * writes an audit row. This route only translates the date-only input and
 * keeps the service call shape stable for the UI.
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ packId: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const { packId } = await params;

    const body = await req.json().catch(() => null);
    const parsed = updatePackSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const { totalSessions, remainingSessions, expiresAt, expectedTotalSessions, expectedRemainingSessions, expectedExpiresAt, reason } =
      parsed.data;

    if (remainingSessions > totalSessions) {
      return NextResponse.json(
        { error: "Remaining sessions cannot exceed total sessions" },
        { status: 400 }
      );
    }

    let expiresAtMs: number | null = null;
    if (expiresAt !== null) {
      expiresAtMs = dateInputToUtcMillis(expiresAt);
      if (expiresAtMs === null) {
        return NextResponse.json(
          { error: "Access review date must be a valid YYYY-MM-DD date" },
          { status: 400 }
        );
      }
    }

    const convex = getConvexClient();
    const clerkAuth = await auth();
    const token = await clerkAuth.getToken({ template: "convex" });
    if (!token) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    convex.setAuth(token);

    const updated = await convex.mutation(api.sessionPacks.adminUpdatePackDetails, {
      id: packId as Id<"sessionPacks">,
      totalSessions,
      remainingSessions,
      expiresAt: expiresAtMs,
      expectedTotalSessions,
      expectedRemainingSessions,
      expectedExpiresAt,
      reason,
    });

    return NextResponse.json({ success: true, sessionPack: updated });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Forbidden" },
        { status: 403 }
      );
    }

    const convexError = getConvexErrorPayload(error);
    if (convexError) {
      const status = statusForConvexError(convexError.code);
      if (status !== 500) {
        return NextResponse.json(
          {
            error: convexError.message ?? "Session pack update rejected",
            code: convexError.code,
          },
          { status }
        );
      }
    }

    console.error("Error updating session pack:", error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to update session pack" },
      { status: 500 }
    );
  }
}
