import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import type { Id } from "@/convex/_generated/dataModel";
import { convexServerCall } from "@/lib/convex-server-call";
import { requireRoleForApi } from "@/lib/auth-helpers";
import { isForbiddenError, isUnauthorizedError } from "@/lib/errors";
import {
  resolveClerkClient,
  createSignInUrlForUser,
} from "@/lib/clerk-magic-links";
import { findClerkUserIdByEmail } from "@/inngest/functions/payments-helpers";
import { sendEmail, getBaseUrl } from "@/lib/email";
import { buildPurchaseConfirmationEmail } from "@/inngest/functions/payments/purchase-confirmation";
import { reportError } from "@/lib/observability";

/**
 * POST /api/admin/orders/[id]/resend-confirmation
 *
 * Re-sends only the purchase confirmation (receipt + fresh sign-in link) for
 * a paid order. It deliberately does not re-run fulfilment: packs, seats,
 * workspaces and inventory are untouched.
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
): Promise<NextResponse> {
  try {
    await requireRoleForApi("admin");
    const { id } = await params;

    const order = await convexServerCall<any>("/orders/get-by-id-internal", {
      id,
    }).catch(() => null);
    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }
    if (order.status !== "paid") {
      return NextResponse.json(
        { error: "Only paid orders have a purchase confirmation to resend" },
        { status: 409 }
      );
    }

    let email: string | null = null;
    let ownerUserId: string | null = null;

    if (typeof order.userId === "string" && order.userId.startsWith("email:")) {
      email = order.userId.slice("email:".length).trim().toLowerCase() || null;
      if (email) ownerUserId = await findClerkUserIdByEmail(email);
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
        email =
          (
            primary?.emailAddress ??
            user.emailAddresses[0]?.emailAddress ??
            ""
          )
            .trim()
            .toLowerCase() || null;
        ownerUserId = order.userId;
      } catch {
        email = null;
      }
    }

    if (!email) {
      return NextResponse.json(
        { error: "The order owner has no resolvable email address" },
        { status: 409 }
      );
    }

    const baseUrl = getBaseUrl();
    const signIn =
      ownerUserId !== null
        ? await createSignInUrlForUser(ownerUserId, `${baseUrl}/dashboard`)
        : ({ ok: false as const, error: "no_resolved_owner" } as const);

    if (!signIn.ok) {
      await convexServerCall("/orders/set-sign-in-link-status", {
        id,
        status: "failed",
      }).catch(() => undefined);
      return NextResponse.json(
        { error: "Could not create a sign-in link for this buyer" },
        { status: 502 }
      );
    }

    const snapshot = order.productSnapshot ?? null;

    // Use the records the original receipt used: the completed payment for the
    // provider reference and the pack for the session count (carried sessions
    // are included in `totalSessions`, while the product snapshot is only this
    // purchase).
    const payment = await convexServerCall<any>(
      "/payments/get-completed-by-order",
      { orderId: id, provider: order.provider }
    ).catch(() => null);
    const pack = payment
      ? await convexServerCall<any>("/session-packs/get-by-payment-id", {
          paymentId: payment._id,
        }).catch(() => null)
      : null;

    let sessionsCount = Number(
      pack?.totalSessions ?? snapshot?.sessionsPerPack ?? 0
    );
    if (!sessionsCount && order.productId) {
      const product = await convexServerCall<any>(
        "/products/get-public-by-id",
        { id: order.productId as Id<"products"> }
      ).catch(() => null);
      sessionsCount = Number(product?.sessionsPerPack ?? 0);
    }

    const instructorName = snapshot?.instructorId
      ? await convexServerCall<string | null>("/instructors/get-name-by-id", {
          id: snapshot.instructorId as Id<"instructors">,
        }).catch(() => null)
      : null;

    const content = buildPurchaseConfirmationEmail({
      instructorName: instructorName ?? "your instructor",
      sessionsCount,
      pricePaid: order.totalAmount ?? null,
      currency: String(order.currency ?? "USD").toUpperCase(),
      baseUrl,
      signInUrl: signIn.url,
      orderId: id,
      paymentReference:
        payment?.providerPaymentId ?? order.providerOrderId ?? null,
      paymentProvider: order.provider === "paypal" ? "paypal" : "stripe",
    });

    const result = await sendEmail({
      to: email,
      subject: content.subject,
      html: content.html,
      headers: {
        "X-Email-Type": "purchase_confirmation",
        "X-Order-Id": id,
        "X-Provider": order.provider,
      },
      kind: "transactional",
      // A deliberate admin resend is a new attempt; the link is single-use.
      idempotencyKey: `checkout-confirmation:${id}:resend:${randomUUID()}`,
    });

    if (!result.ok) {
      await convexServerCall("/orders/set-sign-in-link-status", {
        id,
        status: "failed",
      }).catch(() => undefined);
      await reportError({
        source: "admin/orders/resend-confirmation",
        error: result,
        message: "Purchase confirmation resend failed",
        level: "warn",
        context: { orderId: id },
      });
      return NextResponse.json(
        { error: "Could not send the confirmation email" },
        { status: 502 }
      );
    }

    await convexServerCall("/orders/set-sign-in-link-status", {
      id,
      status: "sent",
      sentAt: Date.now(),
    }).catch(() => undefined);

    return NextResponse.json({ sent: true });
  } catch (error) {
    if (isUnauthorizedError(error)) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (isForbiddenError(error)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    console.error("Resend confirmation failed:", error);
    return NextResponse.json(
      { error: "Failed to resend the confirmation" },
      { status: 500 }
    );
  }
}
