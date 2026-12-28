import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type Stripe from "stripe";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { Id } from "@/convex/_generated/dataModel";
import { stripe } from "@/lib/stripe";
import crypto from "node:crypto";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { convexServerCall } from "@/lib/convex-server-call";
import { reportError } from "@/lib/observability";
import { describeProviderError } from "@/lib/checkout-errors";
import { isActiveUser } from "@/lib/auth-helpers";
import { buildCheckoutRateLimitKey } from "@/lib/checkout-rate-limit-key";
import { rateLimitHttpResponse } from "@/lib/rate-limit-errors";

const checkoutSchema = z.object({
  packId: z.string().min(1, "packId is required"),
  email: z.string().email().optional(),
  fullName: z.string().optional(),
  promotionCode: z.string().optional(),
});

const deletedEmailStatusSchema = z.object({
  deleted: z.boolean(),
});

/**
 * POST /api/checkout/stripe
 * Creates a Stripe checkout session for purchasing a session pack.
 * Supports both authenticated (Clerk) and guest checkout. Creates pending
 * order in Convex, then returns Stripe checkout URL as JSON ({ url }).
 * Client redirects user to Stripe for payment. On success, webhook handles
 * fulfillment. On failure, order is marked failed. Promotion codes supported.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  let orderId: string | null = null;

  try {
    const rawBody = await req.json();
    // Minimal compatibility: accept either `packId` or `productId`
    const body =
      typeof rawBody === "object" && rawBody !== null
        ? {
            packId: rawBody.packId ?? rawBody.productId,
            email: rawBody.email,
            fullName: rawBody.fullName,
            promotionCode: rawBody.promotionCode,
          }
        : rawBody;

    const validationResult = checkoutSchema.safeParse(body as unknown);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid request", details: validationResult.error.issues },
        { status: 400 }
      );
    }

    const { packId, promotionCode, email, fullName } = validationResult.data;
    const convex = getConvexClient();

    // Use public product lookup to support guest checkout
    const pack = await convex.query(api.products.getPurchasableProductById, {
      id: packId as Id<"products">,
    });

    if (!pack) {
      return NextResponse.json({ error: "Pack not found" }, { status: 404 });
    }

    if (!pack.stripePriceId) {
      return NextResponse.json(
        { error: "Stripe price ID not configured for this pack" },
        { status: 400 }
      );
    }

    // Server-side price check before any charge is created.
    //
    // Convex and Stripe hold the same price twice: `products.price` is used for
    // the order total (and every dashboard/report), while `stripePriceId`
    // decides what the buyer is actually charged. A mismatch silently records
    // one number and charges another. Fail closed instead, and alert so the
    // product can be fixed rather than sold at the wrong price.
    const stripePrice = await stripe.prices.retrieve(pack.stripePriceId);
    const convexPriceCents = Math.round(Number(pack.price) * 100);
    if (
      stripePrice.unit_amount === null ||
      !Number.isFinite(convexPriceCents) ||
      stripePrice.unit_amount !== convexPriceCents ||
      (stripePrice.currency ?? "").toLowerCase() !== (pack.currency ?? "usd").toLowerCase()
    ) {
      await reportError({
        source: "checkout/stripe",
        error: new Error("Convex price and Stripe price disagree"),
        message: "Refusing checkout: product price mismatch",
        level: "error",
        context: {
          productId: pack._id,
          stripePriceId: pack.stripePriceId,
          convexPrice: pack.price,
          convexCurrency: pack.currency,
          stripeUnitAmount: stripePrice.unit_amount,
          stripeCurrency: stripePrice.currency,
        },
      });
      return NextResponse.json(
        { error: "This product is temporarily unavailable. Please contact support." },
        { status: 409 }
      );
    }

    let finalPrice = pack.price;

    // Resolve user: if authenticated, use that userId; otherwise upsert by email
    // Try Clerk auth; if it fails (e.g., SDK validation 422), proceed as guest
    let authedUserId: string | null = null;
    try {
      const authRes = await auth();
      authedUserId = authRes?.userId ?? null;
      if (authedUserId && !(await isActiveUser(authedUserId))) {
        return NextResponse.json({ error: "Account is inactive or deleted" }, { status: 403 });
      }
    } catch (e: any) {
      const status = e?.status ?? e?.statusCode;
      const code = e?.code ?? (typeof e?.message === "string" ? e.message : undefined);
      console.error("Clerk auth failed; proceeding as guest", { status, code });
      authedUserId = null;
    }
    let userIdForOrder: string | null = authedUserId ?? null;
    let customerEmail: string | undefined = undefined;

    let createdNewUser = false;
    if (!userIdForOrder) {
      if (!email || !fullName) {
        return NextResponse.json(
          { error: "Email and full name are required" },
          { status: 400 }
        );
      }

      // Normalize email to avoid duplicate accounts for the same mailbox
      const normalizedEmail = email.trim().toLowerCase();
      customerEmail = normalizedEmail;

      // Deleted-user P0: never recreate a Clerk/Convex identity or order for
      // an email that belongs to a deleted/revoked account.
      let deletionStatus: unknown;
      try {
        deletionStatus = await convexServerCall<unknown>(
          "/users/deleted-email-status",
          { email: normalizedEmail }
        );
      } catch (error) {
        console.error("Failed to preflight deleted-user checkout:", error);
        return NextResponse.json(
          { error: "Unable to verify account status" },
          { status: 503 }
        );
      }
      const parsedDeletionStatus =
        deletedEmailStatusSchema.safeParse(deletionStatus);
      if (!parsedDeletionStatus.success) {
        console.error("Invalid deleted-user checkout preflight response");
        return NextResponse.json(
          { error: "Unable to verify account status" },
          { status: 503 }
        );
      }
      if (parsedDeletionStatus.data.deleted) {
        return NextResponse.json(
          { error: "Account is inactive or deleted" },
          { status: 403 }
        );
      }

      try {
        const client = await clerkClient();
        // Try to find existing user by email
        const { data } = await client.users.getUserList({ emailAddress: [normalizedEmail] } as any);
        if (data.length > 0) {
          userIdForOrder = data[0].id;
        } else {
          const [firstName, ...rest] = fullName.trim().split(" ");
          const lastName = rest.join(" ");
          try {
            const created = await client.users.createUser({
              emailAddress: [normalizedEmail],
              firstName: firstName || undefined,
              lastName: lastName || undefined,
              // Mark as a student in public metadata if used by the app
              publicMetadata: { role: "student" },
              // Allow creation without password in instances that require passwords
              // so we can complete guest checkout and send a magic link
              skipPasswordRequirement: true,
            } as any);
            userIdForOrder = created.id;
            createdNewUser = true;
          } catch (e: any) {
            // If user already exists due to a race, fetch again and proceed
            const again = await client.users.getUserList({ emailAddress: [normalizedEmail] } as any);
            if (again.data.length > 0) {
              userIdForOrder = again.data[0].id;
            } else {
              // Any other Clerk error (including 422 form_data_missing): fallback to guest
              const status = e?.status ?? e?.statusCode;
              const code = e?.code ?? (typeof e?.message === "string" ? e.message : undefined);
              console.error("Clerk create/find user failed; proceeding as guest", {
                status,
                code,
              });
              userIdForOrder = "guest";
              createdNewUser = false;
            }
          }
        }
      } catch (e: any) {
        // If even getUserList fails (e.g., 422 or config), proceed as guest
        const status = e?.status ?? e?.statusCode;
        const code = e?.code ?? (typeof e?.message === "string" ? e.message : undefined);
        console.error("Clerk user lookup failed; proceeding as guest", { status, code });
        userIdForOrder = "guest";
        createdNewUser = false;
      }
    }

    // Give Admin a buyer identity for guest checkouts. The Clerk user exists,
    // but without a Convex `users` row the order list renders "Unknown".
    if (!authedUserId && userIdForOrder && userIdForOrder !== "guest" && customerEmail) {
      const [firstName, ...rest] = (fullName ?? "").trim().split(" ");
      try {
        await convexServerCall("/users/create", {
          userId: userIdForOrder,
          clerkId: userIdForOrder,
          email: customerEmail,
          firstName: firstName || undefined,
          lastName: rest.join(" ") || undefined,
          role: "student",
        });
      } catch (error) {
        if (
          error instanceof Error &&
          /deleted|receipt/i.test(error.message)
        ) {
          return NextResponse.json(
            { error: "Account is inactive or deleted" },
            { status: 403 }
          );
        }
        console.error("Failed to upsert Convex user for guest checkout:", error);
      }
    }

    const rateLimitBuyerKey = buildCheckoutRateLimitKey(
      authedUserId ? "user" : "guest",
      authedUserId ?? (email ?? "")
    );

    let order: { _id: string; _creationTime?: number };
    try {
      order = await convexServerCall<{ _id: string; _creationTime?: number }>("/orders/create", {
        userId: userIdForOrder!,
        provider: "stripe",
        totalAmount: finalPrice,
        currency: "usd",
        productId: packId,
        rateLimitBuyerKey,
        // Collapse a double-submit into one pending order. The provider
        // idempotency key below also reuses the Stripe session.
        dedupeWindowMs: 60_000,
        // Hold the seat in the same transaction as the order. Sold out →
        // SOLD_OUT → 409 below, before the buyer ever reaches Stripe.
        reserveInventory: {
          instructorId: pack.instructorId as Id<"instructors">,
          mentorshipType: pack.mentorshipType === "group" ? "group" : "oneOnOne",
        },
        // Fulfilment reads this instead of the live product, so deactivating
        // or editing the product after checkout cannot strand a paid order.
        productSnapshot: {
          name: pack.title,
          price: pack.price,
          currency: pack.currency ?? "usd",
          sessionsPerPack: pack.sessionsPerPack,
          validityDays: pack.validityDays,
          instructorId: pack.instructorId,
          mentorshipType: pack.mentorshipType,
          paypalProductId: pack.paypalProductId,
        },
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes("SOLD_OUT")) {
        return NextResponse.json(
          { error: "This mentorship is sold out. Join the waitlist or check back later." },
          { status: 409 }
        );
      }
      throw error;
    }

    if (!order) {
      return NextResponse.json({ error: "Failed to create order" }, { status: 500 });
    }

    orderId = order._id;

    let baseUrl: string;
    if (process.env.NEXT_PUBLIC_URL) {
      baseUrl = process.env.NEXT_PUBLIC_URL;
    } else if (process.env.VERCEL_URL) {
      baseUrl = `https://${process.env.VERCEL_URL}`;
    } else {
      if (process.env.NODE_ENV === "production") {
        throw new Error("NEXT_PUBLIC_URL or VERCEL_URL must be set in production");
      }
      baseUrl = "http://localhost:3000";
    }

    const discounts: Array<{ coupon?: string; promotion_code?: string }> = [];

    if (promotionCode) {
      discounts.push({ promotion_code: promotionCode });
    }

    let session: Stripe.Checkout.Session;
    try {
      // Deterministic per order: a retry reuses the same provider session via
      // idempotency, and Stripe/PayPal reject the reuse when the parameters
      // (including this cancel URL) changed. Using the order's creation time
      // keeps the signed URL identical across retries.
      const ts = String(order._creationTime ?? Date.now());
      const secret = process.env.CANCEL_TOKEN_SECRET;
      const base = `${orderId}:${ts}`;
      const token = secret ? crypto.createHmac("sha256", secret).update(base).digest("hex") : undefined;
      const cancelUrl = token
        ? `${baseUrl}/api/checkout/cancel?order_id=${encodeURIComponent(orderId!)}&ts=${encodeURIComponent(ts)}&token=${encodeURIComponent(token)}`
        : `${baseUrl}/checkout/cancel`;

      const sessionParams: Stripe.Checkout.SessionCreateParams = {
        mode: "payment",
        line_items: [
          {
            price: pack.stripePriceId,
            quantity: 1,
          },
        ],
        // `checkout_order_id` is our Convex order id; `session_id` is Stripe's.
        // The success page needs ours to poll fulfilment, and must never
        // treat Stripe's redirect alone as proof of a completed purchase.
        success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}&checkout_order_id=${encodeURIComponent(orderId)}${createdNewUser ? "&new=1" : ""}${userIdForOrder === "guest" ? "&guest=1" : ""}`,
        cancel_url: cancelUrl,
        metadata: {
          order_id: orderId!,
          user_id: userIdForOrder!,
          pack_id: packId,
        },
        allow_promotion_codes: discounts.length === 0,
        // Match the 35-minute inventory hold (30-minute session + margin).
        // Derive it from the order's fixed creation time, not `now`: a retry
        // within 60s reuses the same order and idempotency key, and Stripe
        // rejects an identical request whose parameters changed.
        expires_at:
          Math.floor((order._creationTime ?? Date.now()) / 1000) + 32 * 60,
      };

      if (discounts.length > 0) {
        sessionParams.discounts = discounts;
      }

      if (customerEmail) {
        sessionParams.customer_email = customerEmail;
      }

      // Same idempotency key on a retry returns the original session, so a
      // double-submit cannot produce two payable pages for one order.
      session = await stripe.checkout.sessions.create(sessionParams, {
        idempotencyKey: `checkout-session:${orderId}`,
      });

      if (session?.id && orderId) {
        try {
          await convexServerCall("/orders/set-provider-order", {
            id: orderId,
            providerOrderId: session.id,
          });
        } catch (error) {
          console.error("Failed to store Stripe session id on the order:", error);
        }
      }

      // Do not send emails from the checkout route; post‑payment emails are handled by Inngest
    } catch (stripeError) {
      if (orderId) {
        try {
          await convex.mutation(api.orders.updateOrder, {
            id: orderId as Id<"orders">,
            status: "failed",
            serviceKey: process.env.CONVEX_HTTP_KEY,
          });
        } catch (updateError) {
          console.error(`Failed to update order ${orderId} to failed:`, updateError);
        }
      }
      throw stripeError;
    }

    return NextResponse.json({ url: session.url });
  } catch (error: unknown) {
    const rateLimitResponse = rateLimitHttpResponse(error, {
      route: "POST /api/checkout/stripe",
    });
    if (rateLimitResponse) return rateLimitResponse;

    // Prefer Clerk 422 details when available; otherwise sanitized logging
    const isClerkErr = (err: unknown): err is {
      clerkError: true;
      status?: number;
      code?: string;
      clerkTraceId?: string;
      errors?: Array<unknown>;
    } => {
      if (typeof err !== "object" || err === null) return false;
      if (!("clerkError" in err)) return false;
      const val = (err as { clerkError?: unknown }).clerkError;
      return typeof val === "boolean" && val === true;
    };

    const sanitize = (errors: Array<unknown> | undefined) => {
      if (!Array.isArray(errors)) return [] as Array<{ code: string | null; type: string | null }>;
      return errors.map((e) => {
        if (e && typeof e === "object") {
          let code: string | null = null;
          let type: string | null = null;
          if ("code" in (e as object) && typeof (e as any).code === "string") code = (e as any).code;
          if ("type" in (e as object) && typeof (e as any).type === "string") type = (e as any).type;
          return { code, type };
        }
        return { code: null, type: null };
      });
    };

    if (isClerkErr(error) && error.status === 422) {
      const details = sanitize(error.errors);
      console.error("Clerk API error details:", {
        status: error.status,
        code: error.code,
        clerkTraceId: error.clerkTraceId,
        errors: details,
      });

      if (orderId) {
        try {
          const convex = getConvexClient();
          await convex.mutation(api.orders.updateOrder, {
            id: orderId as Id<"orders">,
            status: "failed",
            serviceKey: process.env.CONVEX_HTTP_KEY,
            failureCode: error.code ?? "clerk_error",
            failureMessage: "Clerk user creation failed during checkout",
          });
        } catch (cleanupError) {
          console.error(`Failed to cleanup order ${orderId}:`, cleanupError);
        }
      }

      return NextResponse.json(
        { error: "User creation failed", code: error.code ?? "clerk_error", details },
        { status: 422 }
      );
    }

    const failure = describeProviderError(error);
    console.error("Checkout error:", {
      code: failure.code,
      statusCode: failure.statusCode,
      message: failure.message,
      details: failure.details,
      debugId: failure.debugId,
    });

    if (orderId) {
      try {
        const convex = getConvexClient();
        await convex.mutation(api.orders.updateOrder, {
          id: orderId as Id<"orders">,
          status: "failed",
            serviceKey: process.env.CONVEX_HTTP_KEY,
          failureCode: failure.code ?? undefined,
          failureMessage: failure.details.length
            ? `${failure.message} (${failure.details.join("; ")})`.slice(0, 500)
            : failure.message,
          failureDebugId: failure.debugId ?? undefined,
        });
      } catch (cleanupError) {
        console.error(`Failed to cleanup order ${orderId}:`, cleanupError);
      }
    }

    return NextResponse.json(
      { error: "Checkout failed", code: failure.code ?? undefined },
      { status: 502 }
    );
  }
}
