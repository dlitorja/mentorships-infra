import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";

/**
 * GET /api/admin/unlinked-buyers
 *
 * Buyers who paid as guests and whose packs/seats/workspaces are still under
 * `email:<address>` after 24 h, grouped by address. `W5b`.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const convex = await getAuthenticatedConvexClient();
    const params = req.nextUrl.searchParams;
    const result = await convex.query(api.unlinkedBuyers.listUnlinkedBuyers, {
      afterPacks: params.get("afterPacks") ?? undefined,
      afterSeats: params.get("afterSeats") ?? undefined,
      afterWorkspaces: params.get("afterWorkspaces") ?? undefined,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Unlinked buyers query failed:", error);
    return NextResponse.json(
      { error: "Failed to list unlinked buyers" },
      { status: 500 }
    );
  }
}
