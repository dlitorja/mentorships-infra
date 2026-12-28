import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/convex";
import { Id } from "@/convex/_generated/dataModel";
import { createPayPalOrder } from "@mentorships/payments";
import { describeProviderError } from "@/lib/checkout-errors";
import crypto from "node:crypto";
import { auth, clerkClient } from "@clerk/nextjs/server";
import { convexServerCall } from "@/lib/convex-server-call";
import { isActiveUser } from "@/lib/auth-helpers";
import { buildCheckoutRateLimitKey } from "@/lib/checkout-rate-limit-key";
import { rateLimitHttpResponse } from "@/lib/rate-limit-errors";

const checkoutSchema = z.object({
  packId: z.string().min(1, "packId is required"),
  email: z.string().email().optional(),
  fullName: z.string().optional(),
});

const deletedEmailStatusSchema = z.object({
  deleted: z.boolean(),
});

/**
 * POST /api/checkout/paypal
 * Creates a PayPal order for purchasing a session pack.
 * Supports both authenticated (Clerk) and guest checkout. Creates pending
 * order in Convex, then returns PayPal approval URL. On capture, webhook
 * handles fulfillment. On failure, order is marked failed.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  let orderId: string | null = null;

  try {
    // Public checkout: proceed without authentication
    const rawBody = await req.json();
    // Minimal compatibility: accept either `packId` or `productId`
    const body =
      typeof rawBody === "object" && rawBody !== null
        ? { packId: rawBody.packId ?? rawBody.productId, email: rawBody.email, fullName: rawBody.fullName }
        : rawBody;

    const validationResult = checkoutSchema.safeParse(body as unknown);
    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid request", details: validationResult.error.issues },
        { status: 400 }
      );
    }

    const { packId, email, fullName } = validationResult.data;
    const convex = getConvexClient();

    // Use public lookup to support guest checkout
    const pack = await convex.query(api.products.getPurchasableProductById, {
      id: packId as Id<"products">,
    });

    if (!pack) {
      return NextResponse.json({ error: "Pack not found" }, { status: 404 });
    }

    // Resolve user: if authenticated, use that userId; otherwise upsert by email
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

    let createdNewUser = false;
    if (!userIdForOrder) {
      if (!email || !fullName) {
        return NextResponse.json(
          { error: "Email and full name are required" },
          { status: 400 }
        );
      }
      const client = await clerkClient();
      const normalizedEmail = email.trim().toLowerCase();
      // Deleted-user P0: reject checkout email belonging to a deleted account.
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
              publicMetadata: { role: "student" },
              // Allow creation without password in instances that require passwords
              skipPasswordRequirement: true,
            } as any);
            userIdForOrder = created.id;
            createdNewUser = true;
          } catch (e: any) {
            const again = await client.users.getUserList({ emailAddress: [normalizedEmail] } as any);
            if (again.data.length > 0) {
              userIdForOrder = again.data[0].id;
            } else {
              // Clerk failure or validation -> proceed as guest
              const status = e?.status ?? e?.statusCode;
              const code = e?.code ?? (typeof e?.message === "string" ? e.message : undefined);
              console.error("Clerk create/find user failed; proceeding as guest", { status, code });
              userIdForOrder = "guest";
              createdNewUser = false;
            }
          }
        }
      } catch (e: any) {
        const status = e?.status ?? e?.statusCode;
        const code = e?.code ?? (typeof e?.message === "string" ? e.message : undefined);
        console.error("Clerk user lookup failed; proceeding as guest", { status, code });
        userIdForOrder = "guest";
        createdNewUser = false;
      }
    }

    // Give Admin a buyer identity for guest checkouts (see the Stripe route).
    if (!authedUserId && userIdForOrder && userIdForOrder !== "guest" && email && fullName) {
      const normalizedEmail = email.trim().toLowerCase();
      const [firstName, ...rest] = fullName.trim().split(" ");
      try {
        await convexServerCall("/users/create", {
          userId: userIdForOrder,
          clerkId: userIdForOrder,
          email: normalizedEmail,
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

    let order: {
      _id: string;
      _creationTime?: number;
      status?: string;
      checkoutAttempt?: number;
    };
    try {
      order = await convexServerCall<{
        _id: string;
        _creationTime?: number;
        status?: string;
        checkoutAttempt?: number;
      }>("/orders/create", {
        userId: userIdForOrder!,
        provider: "paypal",
        totalAmount: pack.price,
        currency: "usd",
        productId: packId,
        rateLimitBuyerKey,
        // A double-click (or a client retry) created two identical pending
        // orders per attempt. Reuse one inside a short window; the provider
        // request id below reuses the PayPal order as well.
        dedupeWindowMs: 60_000,
        // Hold the seat in the same transaction as the order (see Stripe).
        reserveInventory: {
          instructorId: pack.instructorId as Id<"instructors">,
          mentorshipType: pack.mentorshipType === "group" ? "group" : "oneOnOne",
        },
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

    // Already paid: do not create a second PayPal order (double charge). Send
    // the buyer to the success page, which polls fulfilment.
    if (order.status === "paid") {
      return NextResponse.json({
        checkoutUrl: `${baseUrl}/checkout/success?checkout_order_id=${encodeURIComponent(orderId)}`,
      });
    }

    let attempt = order.checkoutAttempt ?? 0;
    let paypalOrder;
    try {
      // Build signed cancel URL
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

      const paypalMetadata = {
        userId: userIdForOrder!,
        instructorId: pack.instructorId || "",
        productId: packId,
        paypalProductId: pack.paypalProductId || undefined,
        orderId: JSON.stringify({ orderId: orderId, packId }),
        attempt,
      };
      // `order_id` is PayPal's order id (used by the capture call);
      // `checkout_order_id` is our Convex order id (used to poll fulfilment).
      // PayPal appends `token` (the PayPal order id) and `PayerID` to this
      // URL itself. Embedding a literal `{ORDER_ID}` here made `return_url`
      // fail PayPal's `uri` format check and rejected the whole order with
      // INVALID_REQUEST.
      const returnUrl = `${baseUrl}/checkout/success?checkout_order_id=${encodeURIComponent(orderId)}${createdNewUser ? "&new=1" : ""}${userIdForOrder === "guest" ? "&guest=1" : ""}`;

      const createForAttempt = (nextAttempt: number) =>
        createPayPalOrder(
          pack.price,
          "usd",
          { ...paypalMetadata, attempt: nextAttempt },
          returnUrl,
          cancelUrl,
          {
            // Attempt 0 keeps the original request id so an order created
            // before this change is still reused by PayPal idempotency.
            paypalRequestId:
              nextAttempt > 0 ? `${orderId!}-${nextAttempt}` : orderId!,
          }
        );

      try {
        paypalOrder = await createForAttempt(attempt);
      } catch (error) {
        // PayPal reports the actionable reason in `details[0].issue`, while the
        // error name/message only says UNPROCESSABLE_ENTITY. The shared
        // normalizer is the one place that separates them.
        const failure = describeProviderError(error);
        if (
          failure.issue !== "DUPLICATE_INVOICE_ID" &&
          failure.code !== "DUPLICATE_INVOICE_ID" &&
          !(error instanceof Error && error.message.includes("DUPLICATE_INVOICE_ID"))
        ) {
          throw error;
        }
        // The invoice id was already used (a previous attempt captured or
        // was left behind). A new attempt gets a fresh invoice/request id.
        const bumped = await convexServerCall<{ attempt: number }>(
          "/orders/bump-checkout-attempt",
          { id: orderId }
        );
        attempt = bumped?.attempt ?? attempt + 1;
        paypalOrder = await createForAttempt(attempt);
      }

      if (paypalOrder?.orderId && orderId) {
        try {
          await convexServerCall("/orders/set-provider-order", {
            id: orderId,
            providerOrderId: paypalOrder.orderId,
          });
        } catch (error) {
          console.error("Failed to store PayPal order id on the order:", error);
        }
      }

      // Do not send emails from the checkout route; post‑payment emails are handled by Inngest
    } catch (paypalError) {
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
      throw paypalError;
    }

    return NextResponse.json({ url: paypalOrder.approvalUrl, orderId: paypalOrder.orderId });
  } catch (error) {
    const rateLimitResponse = rateLimitHttpResponse(error, {
      route: "POST /api/checkout/paypal",
    });
    if (rateLimitResponse) return rateLimitResponse;

    const failure = describeProviderError(error);
    console.error("PayPal checkout error:", {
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
      {
        error: "Checkout failed",
        // Safe provider code for the client/support; never the raw body.
        code: failure.code ?? undefined,
      },
      { status: 502 }
    );
  }
}
