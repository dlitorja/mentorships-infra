import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { convexServerCall } from "@/lib/convex-server-call";
import { protectWithRateLimit } from "@/lib/ratelimit";
import {
  resolveClerkClient,
  createSignInUrlForUser,
} from "@/lib/clerk-magic-links";
import { findClerkUserIdByEmail } from "@/inngest/functions/payments-helpers";
import { sendEmail, getBaseUrl } from "@/lib/email";
import { buildSignInLinkEmail } from "@/lib/emails/sign-in-link";
import { reportError } from "@/lib/observability";

const bodySchema = z.object({
  orderId: z.string().min(1),
  email: z.string().email(),
});

/**
 * POST /api/checkout/resend-signin-link
 *
 * Re-issues the 30-day sign-in ticket for a paid order and emails it to the
 * address the order belongs to. Always returns `{ ok: true }` when the order
 * or email does not match, so the endpoint cannot be used to enumerate orders
 * or addresses. Rate-limited with the auth policy.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const limited = await protectWithRateLimit(req, { policy: "auth" });
  if (limited) return limited;

  const body = await req.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ ok: true });
  }

  const email = parsed.data.email.trim().toLowerCase();
  const order = await convexServerCall<any>("/orders/get-by-id-internal", {
    id: parsed.data.orderId,
  }).catch(() => null);
  if (!order) return NextResponse.json({ ok: true });

  let ownerEmail: string | null = null;
  let ownerUserId: string | null = null;

  if (typeof order.userId === "string" && order.userId.startsWith("email:")) {
    ownerEmail = order.userId.slice("email:".length).trim().toLowerCase();
    ownerUserId = await findClerkUserIdByEmail(email);
  } else if (
    typeof order.userId === "string" &&
    order.userId.startsWith("user_")
  ) {
    try {
      const clerk = await resolveClerkClient();
      const user = await clerk.users.getUser(order.userId);
      const primary = user.emailAddresses.find(
        (entry) => entry.id === user.primaryEmailAddressId
      );
      ownerEmail =
        (
          primary?.emailAddress ??
          user.emailAddresses[0]?.emailAddress ??
          ""
        )
          .trim()
          .toLowerCase() || null;
      ownerUserId = order.userId;
    } catch {
      ownerEmail = null;
    }
  }

  // Ownership mismatch, unknown owner, or no Clerk account to issue a ticket
  // for: acknowledge generically without sending anything.
  if (!ownerEmail || ownerEmail !== email || !ownerUserId) {
    return NextResponse.json({ ok: true });
  }

  const baseUrl = getBaseUrl();
  const signIn = await createSignInUrlForUser(
    ownerUserId,
    `${baseUrl}/dashboard`
  );
  let status: "sent" | "failed" = "failed";

  if (signIn.ok) {
    const content = buildSignInLinkEmail({
      baseUrl,
      orderId: order._id,
      signInUrl: signIn.url,
    });
    const result = await sendEmail({
      to: email,
      subject: content.subject,
      html: content.html,
      text: content.text,
      kind: "transactional",
      // A deliberate resend is a new attempt; the link itself is single-use.
      idempotencyKey: `signin-resend:${order._id}:${randomUUID()}`,
    });
    status = result.ok ? "sent" : "failed";
    if (!result.ok) {
      await reportError({
        source: "checkout/resend-signin-link",
        error: result,
        message: "Sign-in link resend failed",
        level: "warn",
        context: { orderId: order._id },
      });
    }
  }

  await convexServerCall("/orders/set-sign-in-link-status", {
    id: order._id,
    status,
  }).catch(() => undefined);

  // Keep the response identical for success and failure.
  return NextResponse.json({ ok: true });
}
