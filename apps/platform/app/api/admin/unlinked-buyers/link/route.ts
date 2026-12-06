import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { findClerkUserIdByEmail } from "@/inngest/functions/payments-helpers";

const bodySchema = z.object({ email: z.string().email() });

/**
 * POST /api/admin/unlinked-buyers/link
 *
 * Links the `email:<address>` placeholder to the Clerk account that **already
 * owns that address**. The address is the whole guard: the API resolves the
 * Clerk user by it, and the Convex mutation re-checks any synced `users` row,
 * so a different-address link cannot be made from this surface.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const parsed = bodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
    }

    const email = parsed.data.email.trim().toLowerCase();
    const clerkUserId = await findClerkUserIdByEmail(email);
    if (!clerkUserId) {
      return NextResponse.json(
        {
          error:
            "No Clerk account uses this address yet. Send a claim email so the buyer can sign up with it.",
          code: "no_account",
        },
        { status: 409 }
      );
    }

    const convex = await getAuthenticatedConvexClient();
    let linked: {
      sessionPacks: number;
      seatReservations: number;
      workspaces: number;
    };
    try {
      linked = await convex.mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
        email,
        clerkUserId,
      });
    } catch (error) {
      // ConvexError carries structured data in production; the message-prefix
      // fallback covers an older deployment.
      const payload = (error as {
        data?: { code?: string; message?: string };
      }).data;
      const message = error instanceof Error ? error.message : "";
      const code =
        payload?.code ??
        (message.includes("ACCOUNT_NOT_SYNCED")
          ? "ACCOUNT_NOT_SYNCED"
          : message.includes("EMAIL_MISMATCH")
            ? "EMAIL_MISMATCH"
            : null);

      if (code === "ACCOUNT_NOT_SYNCED") {
        return NextResponse.json(
          {
            error:
              payload?.message ??
              "That account has not signed in yet, so ownership cannot be confirmed. Send a claim email; link again after they sign in.",
            code: "account_not_synced",
          },
          { status: 409 }
        );
      }
      if (code === "EMAIL_MISMATCH") {
        return NextResponse.json(
          {
            error:
              payload?.message ??
              "Refusing to link: that account uses a different email address.",
            code: "email_mismatch",
          },
          { status: 409 }
        );
      }
      throw error;
    }

    return NextResponse.json({ ok: true, email, clerkUserId, linked });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Link unlinked buyer failed:", error);
    return NextResponse.json({ error: "Failed to link buyer" }, { status: 500 });
  }
}
