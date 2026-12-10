import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getAuthenticatedConvexClient } from "@/lib/convex";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { convexIdSchema } from "@/lib/validators";
import { sendEmail } from "@/lib/email";
import { reportError } from "@/lib/observability";

const paramsSchema = z.object({ id: convexIdSchema });

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function bodyToHtml(body: string): string {
  const paragraphs = body
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br />")}</p>`);
  return paragraphs.join("\n");
}

function statusFor(error: unknown): number {
  if (isUnauthorizedError(error)) return 401;
  if (isForbiddenError(error)) return 403;
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("Unauthorized")) return 401;
  if (message.startsWith("Forbidden")) return 403;
  return 500;
}

/**
 * POST /api/admin/failed-payments/[id]/send
 *
 * Sends one edited failed-payment draft through Resend. Admin-only, and the
 * draft must still be in `draft` status. The Resend idempotency key is derived
 * from the draft id so a double click cannot deliver the email twice.
 */
export async function POST(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    // Sending is deliberately narrower than viewing: admin only.
    await requireRoleForApi("admin");

    const rawParams = await context.params;
    const parsedParams = paramsSchema.safeParse(rawParams);
    if (!parsedParams.success) {
      return NextResponse.json({ error: "Invalid draft id" }, { status: 400 });
    }
    const id = parsedParams.data.id as Id<"stripeFailedPayments">;

    const convex = await getAuthenticatedConvexClient();
    const claim = await convex.mutation(api.stripeFailedPayments.claimForSend, {
      id,
    });

    if (!claim.ok) {
      if (claim.reason === "sent") {
        return NextResponse.json({
          ok: true,
          alreadySent: true,
          resendMessageId: claim.resendMessageId ?? null,
        });
      }
      if (claim.reason === "sending") {
        return NextResponse.json(
          { error: "A send is already in progress for this draft" },
          { status: 409 }
        );
      }
      if (claim.reason === "no_email") {
        return NextResponse.json(
          { error: "Draft has no recipient email; add one by hand before sending" },
          { status: 409 }
        );
      }
      if (claim.reason === "not_found") {
        return NextResponse.json({ error: "Draft not found" }, { status: 404 });
      }
      return NextResponse.json(
        { error: `Cannot send a ${claim.reason} draft` },
        { status: 409 }
      );
    }

    // The claim froze subject/body/recipient, so a concurrent edit cannot
    // change what the payer receives.
    const result = await sendEmail({
      to: claim.payerEmail,
      subject: claim.subject,
      text: claim.body,
      html: bodyToHtml(claim.body),
      kind: "transactional",
      idempotencyKey: `stripe-failed-payment-${id}`,
    });

    if (!result.ok) {
      const reason = "skipped" in result ? result.reason : result.error;
      // Release the claim so the draft can be retried after a transient
      // provider failure.
      await convex
        .mutation(api.stripeFailedPayments.releaseSendClaim, { id })
        .catch(() => undefined);
      await reportError({
        source: "api/admin/failed-payments/send",
        error: new Error(reason),
        message: "Failed to send failed-payment draft",
        level: "error",
        context: { draftId: id },
      });
      return NextResponse.json({ error: reason }, { status: 502 });
    }

    let marked: { ok: boolean; alreadySent: boolean };
    try {
      marked = await convex.mutation(api.stripeFailedPayments.markSent, {
        id,
        resendMessageId: result.id ?? "",
      });
    } catch (error) {
      // The email was accepted by Resend. Keep the row in `sending` (the claim
      // is not released) so it cannot slip back into the editable draft queue;
      // the stable idempotency key makes a later retry safe.
      await reportError({
        source: "api/admin/failed-payments/send",
        error,
        message: "Email sent but the draft could not be marked sent",
        level: "error",
        context: { draftId: id, resendMessageId: result.id },
      });
      return NextResponse.json(
        {
          error:
            "Email was sent, but the queue could not record it. It is in Sending; retry the send after two minutes (the Resend key prevents a duplicate).",
        },
        { status: 502 }
      );
    }

    return NextResponse.json({
      ok: true,
      alreadySent: marked.alreadySent,
      resendMessageId: result.id,
    });
  } catch (error) {
    if (statusFor(error) === 500) {
      await reportError({
        source: "api/admin/failed-payments/send",
        error,
        message: "Failed to send failed-payment draft",
        level: "error",
      });
    }
    return NextResponse.json(
      { error: "Failed to send draft" },
      { status: statusFor(error) }
    );
  }
}
