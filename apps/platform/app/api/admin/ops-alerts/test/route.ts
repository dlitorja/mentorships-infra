import { NextResponse } from "next/server";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";

/**
 * POST /api/admin/ops-alerts/test
 *
 * Sends one real operational alert through the same record → Discord → mark
 * delivered path as production incidents, so delivery can be verified without
 * waiting for a failure. The unique dedupe key guarantees every click sends.
 */
export async function POST(): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");

    const result = await sendOpsAlert({
      severity: "info",
      event: "ops.test_alert",
      message: "Test alert requested from the Admin dashboard",
      source: "admin/ops-alerts/test",
      dedupeKey: `ops.test_alert:${Date.now()}`,
      context: { requestedFrom: "admin" },
    });

    return NextResponse.json(result);
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Test ops alert failed:", error);
    return NextResponse.json(
      { error: "Failed to send the test alert" },
      { status: 500 }
    );
  }
}
