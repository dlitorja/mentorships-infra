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
    const linked = await convex.mutation(api.unlinkedBuyers.linkUnlinkedBuyer, {
      email,
      clerkUserId,
    });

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
