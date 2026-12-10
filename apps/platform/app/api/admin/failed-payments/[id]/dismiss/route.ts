import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { convexIdSchema } from "@/lib/validators";

const paramsSchema = z.object({ id: convexIdSchema });

function statusFor(error: unknown): number {
  if (isUnauthorizedError(error)) return 401;
  if (isForbiddenError(error)) return 403;
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Unauthorized")) return 401;
  if (message.startsWith("Forbidden")) return 403;
  return 500;
}

/** POST /api/admin/failed-payments/[id]/dismiss — admin only. */
export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");

    const parsedParams = paramsSchema.safeParse(await context.params);
    if (!parsedParams.success) {
      return NextResponse.json({ error: "Invalid draft id" }, { status: 400 });
    }

    const convex = await getAuthenticatedConvexClient();
    await convex.mutation(api.stripeFailedPayments.dismiss, {
      id: parsedParams.data.id as Id<"stripeFailedPayments">,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json(
      { error: "Failed to dismiss draft" },
      { status: statusFor(error) }
    );
  }
}
