import { NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";

/**
 * GET /api/admin/orders/needs-attention
 *
 * Paid orders whose entitlement did not complete after a 10-minute grace
 * period. Every row is recoverable from the order detail with the reconcile
 * action (`force: true`).
 */
export async function GET(): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const convex = await getAuthenticatedConvexClient();
    const items = await convex.query(api.orders.getOrdersNeedingAttention, {});
    return NextResponse.json({ items });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Orders needing attention failed:", error);
    return NextResponse.json(
      { error: "Failed to list orders needing attention" },
      { status: 500 }
    );
  }
}
