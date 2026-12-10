import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { convexIdSchema } from "@/lib/validators";

const paramsSchema = z.object({ id: convexIdSchema });
const bodySchema = z.object({
  draftSubject: z.string().trim().min(1).max(300),
  draftBody: z.string().trim().min(1).max(10_000),
  // Stripe omits the payer email on some invoices; the admin can add it here.
  payerEmail: z.string().trim().email().max(320).optional(),
});

function statusFor(error: unknown): number {
  if (isUnauthorizedError(error)) return 401;
  if (isForbiddenError(error)) return 403;
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Unauthorized")) return 401;
  if (message.startsWith("Forbidden")) return 403;
  return 500;
}

/** PATCH /api/admin/failed-payments/[id] — edit a draft's copy. Admin only. */
export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");

    const parsedParams = paramsSchema.safeParse(await context.params);
    if (!parsedParams.success) {
      return NextResponse.json({ error: "Invalid draft id" }, { status: 400 });
    }
    const parsedBody = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsedBody.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsedBody.error.issues },
        { status: 400 }
      );
    }

    const convex = await getAuthenticatedConvexClient();
    await convex.mutation(api.stripeFailedPayments.updateDraft, {
      id: parsedParams.data.id as Id<"stripeFailedPayments">,
      draftSubject: parsedBody.data.draftSubject,
      draftBody: parsedBody.data.draftBody,
      payerEmail: parsedBody.data.payerEmail,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    const status = statusFor(error);
    return NextResponse.json(
      { error: status === 403 ? "Admin role required" : "Failed to update draft" },
      { status }
    );
  }
}
