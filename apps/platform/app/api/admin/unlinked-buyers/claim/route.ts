import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import { protectWithRateLimit } from "@/lib/ratelimit";
import { findClerkUserIdByEmail } from "@/inngest/functions/payments-helpers";
import { createSignInUrlForUser } from "@/lib/clerk-magic-links";
import { createStudentClerkInvitation } from "@/lib/clerk-invitations";
import { sendEmail, getBaseUrl } from "@/lib/email";
import { buildClaimAccountEmail } from "@/lib/emails/claim-account";
import { reportError } from "@/lib/observability";

const bodySchema = z.object({ email: z.string().email() });

/**
 * POST /api/admin/unlinked-buyers/claim
 *
 * Nudges a buyer whose packs are still under `email:<address>`:
 * - an existing Clerk account gets a fresh 30-day sign-in link (same
 *   primitive as the checkout resend);
 * - an address with no account gets a Clerk student invitation, so sign-up
 *   is bound to the address that owns the packs. The existing
 *   `clerk/user.created` linker then moves them.
 *
 * It deliberately does **not** link anything itself: linking to a different
 * address is an identity decision, and the admin Link action handles the
 * same-address case explicitly.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const limited = await protectWithRateLimit(req, { policy: "auth" });
  if (limited) return limited;

  try {
    await requireRoleForApi("admin");
    const parsed = bodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "A valid email is required" }, { status: 400 });
    }

    const email = parsed.data.email.trim().toLowerCase();
    const baseUrl = getBaseUrl();
    const clerkUserId = await findClerkUserIdByEmail(email);

    if (clerkUserId) {
      const signIn = await createSignInUrlForUser(
        clerkUserId,
        `${baseUrl}/dashboard`
      );
      if (!signIn.ok) {
        return NextResponse.json(
          { error: "Could not create a sign-in link for this account" },
          { status: 502 }
        );
      }

      const content = buildClaimAccountEmail({
        baseUrl,
        email,
        signInUrl: signIn.url,
      });
      const result = await sendEmail({
        to: email,
        subject: content.subject,
        html: content.html,
        text: content.text,
        kind: "transactional",
        idempotencyKey: `claim-account:${email}:${randomUUID()}`,
      });

      if (!result.ok) {
        await reportError({
          source: "admin/unlinked-buyers/claim",
          error: result,
          message: "Claim email (sign-in) failed",
          level: "warn",
          context: { email },
        });
        return NextResponse.json(
          { error: "The sign-in email could not be sent" },
          { status: 502 }
        );
      }

      return NextResponse.json({ ok: true, mode: "signin" });
    }

    const invitation = await createStudentClerkInvitation({
      emailAddress: email,
      redirectUrl: `${baseUrl}/sign-up-redirect`,
      // A claim email is a deliberate resend. A pending invitation from an
      // earlier send must not turn this into a 502; Clerk's `ignoreExisting`
      // issues a fresh invitation and the older link stays valid for the same
      // address, so there is no wrong-account risk.
      ignoreExisting: true,
    });
    if (!invitation.success) {
      await reportError({
        source: "admin/unlinked-buyers/claim",
        error: new Error(invitation.error ?? "invitation failed"),
        message: "Claim invitation failed",
        level: "warn",
        context: { email },
      });
      return NextResponse.json(
        { error: invitation.error ?? "The invitation could not be sent" },
        { status: 502 }
      );
    }

    return NextResponse.json({ ok: true, mode: "invitation" });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Claim email failed:", error);
    return NextResponse.json({ error: "Failed to send claim email" }, { status: 500 });
  }
}
