import { NextRequest, NextResponse } from "next/server";
import { convexServerCall } from "@/lib/convex-server-call";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";

/**
 * POST /api/admin/orders/[id]/cancel
 *
 * Cancels a pending order that was never paid (an abandoned provider session or
 * a repeat purchase rejected at capture). Paid orders must be refunded, not
 * canceled; the Convex mutation enforces that.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const { id } = await params;

    const order = await convexServerCall<{ status?: string } | null>(
      "/orders/get-by-id-internal",
      { id }
    );
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    if (order.status !== "pending") {
      return NextResponse.json(
        { error: "Only pending orders can be canceled" },
        { status: 409 }
      );
    }

    const canceled = await convexServerCall("/orders/cancel", { id });
    return NextResponse.json({ success: true, order: canceled });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json(
        { error: "Forbidden: Admin role required" },
        { status: 403 }
      );
    }
    console.error("Failed to cancel order:", error);
    return NextResponse.json(
      { error: "Could not cancel the order" },
      { status: 500 }
    );
  }
}
