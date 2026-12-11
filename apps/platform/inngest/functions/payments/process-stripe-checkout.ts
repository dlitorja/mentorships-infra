import { inngest } from "../../client";
import { Id } from "@/convex/_generated/dataModel";
import { convexServerCall } from "@/lib/convex-server-call";
import { stripe } from "@/lib/stripe";
import { sendEmail } from "@/lib/email";
import { reportError, reportInfo } from "@/lib/observability";
import { sendOpsAlert } from "@/lib/ops-alerts";
import { purchaseConfirmationFailureContext } from "@/lib/purchase-confirmation-alert";
import { createSignInUrlForUser } from "@/lib/clerk-magic-links";
import { onboardingFlow } from "../onboarding";
import {
  ensureBuyerRecord,
  findClerkUserIdByEmail,
  canAcceptExistingSeat,
  getInstructorNameFromClerk,
  parseEmailResult,
} from "../payments-helpers";
import { buildPurchaseConfirmationEmail } from "./purchase-confirmation";

/**
 * Processes a completed Stripe checkout session to fulfill a mentorship purchase.
 *
 * Triggered by: `stripe/checkout.session.completed`
 *
 * Steps:
 * 1. Fetches and validates the order from Convex (with retry loop)
 * 2. Retrieves the full Stripe session with discount details
 * 3. Extracts discount code from promotion/coupon if present
 * 4. Marks the order as paid in Convex, then emits data.sync/order.updated
 * 5. Creates a payment record in Convex, then emits data.sync/payment.created
 * 6. Fetches the product to get instructorId and session count
 * 7. Resolves userId (supports guest checkout with email-based placeholder)
 * 8. Creates a session pack in Convex, then emits data.sync/sessionPack.created
 * 9. Creates a seat reservation in Convex, then emits data.sync/seatReservation.created
 * 10. Ensures an admin-student workspace exists for post-purchase access
 * 11. Decrements instructor inventory (oneOnOne or group)
 * 12. Sends a purchase confirmation email with Clerk magic link for returning users
 * 13. Defers the onboarding flow via `defer()` (typed, fire-and-forget)
 *
 * @returns Object with success status, orderId, sessionPackId, and paymentId
 */
export const processStripeCheckout = inngest.createFunction(
  {
    id: "process-stripe-checkout",
    name: "Process Stripe Checkout",
    retries: 3,
    triggers: [{ event: "stripe/checkout.session.completed" }],
  },
  async ({ event, step, defer }) => {
    const { sessionId, orderId, userId, packId, studentEmail, force } =
      event.data as {
        sessionId: string;
        orderId: string;
        userId: string;
        packId: string;
        studentEmail?: string;
        /**
         * Admin recovery (`reconcile?force=true`). Only a forced rerun may
         * re-fulfil a paid order that predates the explicit fulfilment state;
         * a stray duplicate webhook for such a legacy order must stay a no-op.
         */
        force?: boolean;
      };

    try {
    const order = await step.run("get-order", async () => {
      let attempts = 0;
      let foundOrder = null;
      while (attempts < 3 && !foundOrder) {
        // The internal lookup returns the full order (`userId`, `totalAmount`,
        // `currency`). `/orders/get-public-status` returns only
        // `{status, provider}`, which left `order.userId` undefined for guest
        // orders and made it impossible to reconcile the charged amount.
        foundOrder = await convexServerCall<any>("/orders/get-by-id-internal", {
          id: orderId as Id<"orders">,
        });
        if (!foundOrder) {
          await new Promise((resolve) => setTimeout(resolve, 200 * (attempts + 1)));
          attempts++;
        }
      }
      if (!foundOrder) {
        throw new Error(`Order ${orderId} not found after retries`);
      }
      return foundOrder;
    });

    // Repair the buyer identity before the idempotent early return: a rerun of
    // an order fulfilled before the guest-buyer upsert existed must still
    // create the Convex `users` row (`userId` or `email:` placeholder).
    const buyer = await step.run("ensure-buyer-record", async () => {
      return await ensureBuyerRecord(
        (order.userId as string | undefined) ??
          (userId && userId !== "guest" ? userId : undefined)
      );
    });

    // A duplicate webhook (or a second reconcile) must not start a concurrent
    // fulfilment: `fulfilling` is a claim held by the run already working.
    // `force` is the admin recovery path for a run that died mid-flight.
    if (
      order.status === "paid" &&
      !force &&
      (order.fulfilmentState === "done" ||
        order.fulfilmentState === "fulfilling" ||
        order.fulfilmentState === undefined)
    ) {
      return {
        message: "Order already processed",
        orderId,
        alreadyProcessed: true,
        buyerResolved: Boolean(buyer?.email),
      };
    }

    // Refunded/canceled are terminal. A replayed checkout.session.completed
    // for such an order must not create a second pack for money that was
    // already returned or never taken.
    if (order.status === "refunded" || order.status === "canceled") {
      return {
        message: "Order is in a terminal state; not fulfilling",
        orderId,
        terminalStatus: order.status,
        buyerResolved: Boolean(buyer?.email),
      };
    }

    await step.run("mark-fulfilling", async () => {
      await convexServerCall("/orders/set-fulfilment-state", {
        id: orderId,
        state: "fulfilling",
      }).catch(() => undefined);
    }).catch(() => undefined);

    const fullSession = await step.run("get-stripe-session", async () => {
      return await stripe.checkout.sessions.retrieve(sessionId, {
        expand: ["total_details.breakdown.discounts"],
      });
    });

    // Stripe promotion codes (and any future automatic discounts) make the
    // charged amount lower than the catalog price. The order is what revenue
    // reporting and the admin UI read, so reconcile it with what was actually
    // charged instead of leaving the two disagreeing.
    const chargedTotal =
      typeof fullSession.amount_total === "number"
        ? (fullSession.amount_total / 100).toFixed(2)
        : undefined;
    const chargedCurrency = fullSession.currency?.toUpperCase();

    const catalogTotal = Number(order.totalAmount);
    if (
      chargedTotal !== undefined &&
      Number.isFinite(catalogTotal) &&
      Math.abs(Number(chargedTotal) - catalogTotal) > 0.001
    ) {
      await reportInfo({
        source: "inngest:process-stripe-checkout",
        message: "Stripe charged a different amount than the order total",
        level: "warn",
        context: {
          orderId,
          catalogTotal: order.totalAmount,
          chargedTotal,
          discountTotal: fullSession.total_details?.amount_discount ?? 0,
        },
      });
    }

    const completedOrder = await step.run("update-order", async () => {
      return await convexServerCall<any>("/orders/complete", {
        id: orderId as Id<"orders">,
        // Only present when Stripe reported a total; absent keeps the order's
        // existing catalog amount.
        ...(chargedTotal !== undefined ? { totalAmount: chargedTotal } : {}),
        ...(chargedCurrency ? { currency: chargedCurrency } : {}),
      });
    });

    if (!completedOrder) {
      throw new Error("Failed to complete order");
    }

    // The order may have been refunded/canceled between the read above and
    // the completion call. `completeOrder` refuses to revive it and returns the
    // terminal row; stop before creating a payment/pack.
    if (completedOrder.status !== "paid") {
      return {
        message: "Order is no longer payable; not fulfilling",
        orderId,
        status: completedOrder.status,
      };
    }

    await step.run("sync-order-updated", async () => {
      await inngest.send({
        name: "data.sync/order.updated",
        data: {
          id: completedOrder._id,
          status: completedOrder.status,
          updatedAt: Date.now(),
        },
      });
    });

    const payment = await step.run("create-payment", async () => {
      return await convexServerCall<any>("/payments/create", {
        orderId: orderId as Id<"orders">,
        provider: "stripe",
        providerPaymentId: fullSession.payment_intent as string || sessionId,
        amount: fullSession.amount_total ? (fullSession.amount_total / 100).toString() : "0",
        currency: fullSession.currency?.toUpperCase() || "USD",
        status: "completed",
      });
    });

    if (!payment) {
      throw new Error("Failed to create payment");
    }

    await step.run("sync-payment-created", async () => {
      await inngest.send({
        name: "data.sync/payment.created",
        data: {
          id: payment._id,
          orderId: payment.orderId,
          provider: payment.provider,
          providerPaymentId: payment.providerPaymentId,
          amount: payment.amount,
          currency: payment.currency,
          status: payment.status,
          refundedAmount: payment.refundedAmount ?? null,
          createdAt: payment._creationTime,
          updatedAt: Date.now(),
        },
      });
    });

    const product = await step.run("get-product", async () => {
      // Prefer the snapshot taken at checkout: deactivating or editing the
      // product after payment must not strand the order. Legacy orders with no
      // snapshot fall back to the live product.
      if (order.productSnapshot) {
        return order.productSnapshot;
      }
      const productData = await convexServerCall<any>("/products/get-public-by-id", {
        id: packId as Id<"products">,
      });
      if (!productData) {
        throw new Error(`Product not found: ${packId}`);
      }
      return productData;
    });

    const instructorName = await step.run("get-instructor-name", async () => {
      if (!product.instructorId) return "your instructor";
      return await getInstructorNameFromClerk(product.instructorId as Id<"instructors">, "your instructor");
    });

    const expiresAt = Date.now() + (product.validityDays || 60) * 24 * 60 * 60 * 1000;

    // Resolve userId for guest checkout using Stripe-collected email
    const resolvedUserId = await step.run("resolve-user-id", async () => {
      if (userId && userId !== "guest") return userId;
      const email = studentEmail?.toLowerCase().trim();
      if (!email) return "guest";
      // Ensure a Convex user exists for this email; use a placeholder userId that will be
      // replaced later by syncUser when the visitor signs up with Clerk.
      const placeholderUserId = `email:${email}`;
      try {
        await convexServerCall<any>("/users/create", {
          userId: placeholderUserId,
          email,
          role: "student",
        });
      } catch {
        // Ignore if already exists
      }
      return placeholderUserId;
    });

    const sessionPack = await step.run("create-session-pack", async () => {
      if (!product.instructorId) {
        throw new Error(`Product has no instructorId: ${packId}`);
      }
      return await convexServerCall<any>("/session-packs/create", {
        userId: resolvedUserId,
        instructorId: product.instructorId as Id<"instructors">,
        totalSessions: product.sessionsPerPack,
        remainingSessions: product.sessionsPerPack,
        expiresAt,
        paymentId: payment._id as Id<"payments">,
        productId: packId as Id<"products">,
        // Stored values are `oneOnOne | group`; the admin form submits
        // `one-on-one`, and products.mentorshipType is a plain string.
        mentorshipType: product.mentorshipType === "group" ? "group" : "oneOnOne",
      });
    });

    if (!sessionPack) {
      throw new Error("Failed to create session pack");
    }

    await step.run("sync-session-pack-created", async () => {
      await inngest.send({
        name: "data.sync/sessionPack.created",
        data: {
          id: sessionPack._id,
          userId: sessionPack.userId,
          instructorId: sessionPack.instructorId,
          totalSessions: sessionPack.totalSessions,
          remainingSessions: sessionPack.remainingSessions,
          purchasedAt: sessionPack.purchasedAt,
          expiresAt: sessionPack.expiresAt ?? null,
          status: sessionPack.status,
          paymentId: sessionPack.paymentId,
          createdAt: sessionPack._creationTime,
          updatedAt: Date.now(),
        },
      });
    });

    const seatReservation = await step.run("create-seat-and-workspace", async () => {
      if (!product.instructorId) {
        throw new Error(`Product has no instructorId: ${packId}`);
      }
      try {
        return await convexServerCall<any>("/seat-reservations/create", {
          instructorId: product.instructorId as Id<"instructors">,
          userId: resolvedUserId,
          sessionPackId: sessionPack._id as Id<"sessionPacks">,
          seatExpiresAt: expiresAt,
          gracePeriodEndsAt: expiresAt + (7 * 24 * 60 * 60 * 1000),
        });
      } catch (error) {
        // Any retry (admin recovery, duplicate webhook, deploy-order race) can
        // find the seat already there. The HTTP transport does not preserve the
        // mutation's "already exists" text, so read the seat back instead of
        // matching the error string; if there is none, rethrow the real error.
        const [existing, packNow] = await Promise.all([
          convexServerCall<any>(
            "/seat-reservations/get-by-session-pack",
            { sessionPackId: sessionPack._id as Id<"sessionPacks"> }
          ).catch(() => null),
          // A refund/rollover can land after the pack step. Re-check the pack
          // before accepting a seat that may have just been released.
          convexServerCall<any>("/session-packs/get-by-payment-id", {
            paymentId: payment._id as Id<"payments">,
          }).catch(() => null),
        ]);
        if (canAcceptExistingSeat(existing, packNow)) {
          return existing;
        }
        throw error;
      }
    });

    if (!seatReservation) {
      throw new Error("Failed to create or find seat reservation");
    }

    // Ensure an admin-student workspace exists (post-payment) for buyer ↔ admins
    const adminWorkspace = await step.run("ensure-admin-student-workspace", async () => {
      const CONVEX_DEPLOYMENT_URL = process.env.NEXT_PUBLIC_CONVEX_URL || process.env.CONVEX_DEPLOYMENT_URL;
      const CONVEX_HTTP_KEY = process.env.CONVEX_HTTP_KEY;
      if (!CONVEX_DEPLOYMENT_URL || !CONVEX_HTTP_KEY) {
        return { skipped: true } as const;
      }
      return await convexServerCall<any>("/workspaces/ensure-admin-student", { studentUserId: resolvedUserId });
    });

    await step.run("sync-seat-reservation-created", async () => {
      await inngest.send({
        name: "data.sync/seatReservation.created",
        data: {
          id: seatReservation._id,
          userId: seatReservation.userId,
          instructorId: seatReservation.instructorId as Id<"instructors">,
          sessionPackId: seatReservation.sessionPackId,
          status: seatReservation.status,
          seatExpiresAt: seatReservation.seatExpiresAt ?? null,
          gracePeriodEndsAt: seatReservation.gracePeriodEndsAt ?? null,
          createdAt: seatReservation._creationTime,
          updatedAt: Date.now(),
        },
      });
    });

    const inventoryType = product.mentorshipType === "group" ? "group" : "oneOnOne";
    await step.run("consume-inventory-hold", async () => {
      if (!product.instructorId) {
        throw new Error(`Product has no instructorId: ${packId}`);
      }
      await convexServerCall<any>("/inventory/consume-hold", {
        // The seat was reserved when the order was created; this marks it
        // consumed instead of decrementing again.
        orderId,
        instructorId: product.instructorId as Id<"instructors">,
        type: inventoryType,
        // Idempotent per payment: a duplicate fulfilment (webhook + capture,
        // or an admin recovery) must not consume a second slot.
        purchaseId: `checkout:${payment._id}`,
      });
    });

    // D6: carry any unused sessions from a prior pack with the same
    // instructor into this one, and close the prior pack/seat. Runs after the
    // seat exists so the shared workspace is already in place.
    const rollover = await step.run("rollover-unused-sessions", async () => {
      return await convexServerCall<any>("/session-packs/rollover", {
        userId: sessionPack.userId,
        instructorId: sessionPack.instructorId,
        newSessionPackId: sessionPack._id,
      });
    });

    // First message in both threads: the in-app replacement for the manual
    // "add them on Discord and introduce them" step. Idempotent server-side.
    await step.run("post-onboarding-kickoff", async () => {
      const mentorshipWorkspace = await convexServerCall<any>("/workspaces/by-seat", {
        seatReservationId: seatReservation._id,
      });
      if (!mentorshipWorkspace?._id) return { skipped: true } as const;

      const adminWorkspaceId =
        adminWorkspace && !("skipped" in adminWorkspace)
          ? (adminWorkspace as { id: string }).id
          : undefined;

      return await convexServerCall<any>("/workspaces/onboarding-kickoff", {
        mentorshipWorkspaceId: mentorshipWorkspace._id,
        adminWorkspaceId,
        instructorName,
        sessions: rollover?.totalSessions ?? product.sessionsPerPack ?? 0,
      });
    });

    const sessionsCount = rollover?.totalSessions ?? product.sessionsPerPack ?? 0;
    const pricePaid = fullSession.amount_total ? (fullSession.amount_total / 100).toFixed(2) : null;
    const currency = fullSession.currency?.toUpperCase() || "USD";

    // Post-payment price audit. Checkout already refuses to create a session
    // when the Convex price and the Stripe Price disagree, but a Stripe price
    // can be edited between checkout creation and webhook delivery, and
    // promotion codes legitimately reduce the total. Alert only on the
    // dangerous direction (charged more than the catalog price) and record the
    // discount case for reporting.
    await step.run("audit-paid-amount", async () => {
      const catalogCents = Math.round(Number(product.price) * 100);
      const paidCents = fullSession.amount_total ?? 0;
      if (!Number.isFinite(catalogCents) || catalogCents <= 0) return { skipped: true };

      if (paidCents > catalogCents) {
        await reportError({
          source: "inngest:process-stripe-checkout",
          error: new Error("Buyer charged more than the catalog price"),
          message: "Stripe amount_total exceeds Convex product price",
          level: "error",
          context: {
            orderId,
            productId: packId,
            paidCents,
            catalogCents,
            currency,
          },
        });
      } else if (paidCents < catalogCents) {
        await reportInfo({
          source: "inngest:process-stripe-checkout",
          message: "Buyer paid less than catalog price (discount or promotion)",
          level: "info",
          context: {
            orderId,
            productId: packId,
            paidCents,
            catalogCents,
            discountCents: catalogCents - paidCents,
          },
        });
      }
      return { paidCents, catalogCents };
    });

    // Post-purchase confirmation email (Resend) for ALL purchasers with an email address
    // New step id: a run that completed the old step before this deploy has a
    // memoized result without `linkStatus`, and reusing it would make the
    // status step fail or write an invalid value forever. The email itself is
    // still deduped by the `checkout-confirmation:<orderId>` idempotency key.
    const emailOutcome = await step.run(
      "send-purchase-confirmation-email-v2",
      async () => {
      // Prefer the order owner (the identity the pack is attached to); fall
      // back to the email Stripe collected at checkout.
      const email = (
        buyer?.email ||
        fullSession.customer_details?.email ||
        ""
      ).trim().toLowerCase();
      if (!email) {
        return {
          linkStatus: "skipped" as const,
          skipped: true,
          reason: "no_owner_email",
        };
      }

      const baseUrl =
        process.env.NEXT_PUBLIC_URL ||
        (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:3000");

      // A Clerk sign-in ticket is embedded in the email so a guest-checkout
      // buyer (created without a password) can actually open the pack. Only
      // issue one when the recipient and the ticket target were resolved from
      // the same Clerk account: the `customer_details.email` fallback is not
      // necessarily the owner's address, and mailing it a ticket into the
      // owner's session would be an account takeover.
      const signInUserId = buyer?.email
        ? buyer.userId.startsWith("user_")
          ? buyer.userId
          : await findClerkUserIdByEmail(buyer.email)
        : null;
      const signIn = signInUserId
        ? await createSignInUrlForUser(signInUserId, `${baseUrl}/dashboard`)
        : { ok: false as const, error: "no_resolved_owner" };
      if (!signIn.ok) {
        await reportInfo({
          source: "inngest:process-stripe-checkout",
          message: `Sign-in link failed: ${signIn.error}`,
          level: "warn",
          context: { orderId, ownerId: buyer?.userId ?? resolvedUserId },
        });
      }

      const content = buildPurchaseConfirmationEmail({
        instructorName,
        sessionsCount,
        pricePaid,
        currency,
        baseUrl,
        signInUrl: signIn.ok ? signIn.url : null,
        orderId,
        paymentReference:
          (typeof fullSession.payment_intent === "string"
            ? fullSession.payment_intent
            : null) ?? sessionId,
        paymentProvider: "stripe",
      });

      const res = await sendEmail({
        to: email,
        subject: content.subject,
        html: content.html,
        headers: {
          "X-Email-Type": content.hasSignInLink ? "purchase_confirmation" : "guest_onboarding",
          "X-Order-Id": orderId,
          "X-Provider": "stripe",
        },
        kind: "transactional",
        // Duplicate fulfilment must not send two confirmations.
        idempotencyKey: `checkout-confirmation:${orderId}`,
      });

      const parsedResult = parseEmailResult(res);
      await reportInfo({
        source: "inngest:process-stripe-checkout",
        message: res.ok
          ? "Purchase confirmation email sent"
          : "Purchase confirmation email skipped/failed",
        level: res.ok ? "info" : "warn",
        context: {
          orderId,
          ok: parsedResult.ok,
          hasSignInLink: content.hasSignInLink,
          recipientIsOrderOwner: true,
        },
      });

      if (!res.ok) {
        await sendOpsAlert({
          severity: "warning",
          event: "email.purchase_confirmation.failed",
          message: "Purchase confirmation email was not delivered",
          source: "inngest:process-stripe-checkout",
          entityId: orderId,
          dedupeKey: `email.purchase_confirmation.failed:${orderId}`,
          context: purchaseConfirmationFailureContext({
            orderId,
            provider: "stripe",
            email,
            errorReason: "error" in res ? res.error : res.reason ?? null,
          }),
        });
      }

      return {
        linkStatus: signIn.ok && res.ok ? ("sent" as const) : ("failed" as const),
      };
    }
    );

    // Separate step: a retry here must not recreate the one-time Clerk ticket
    // or resend a confirmation whose content changed under the same
    // idempotency key.
    await step.run("save-sign-in-link-status", async () => {
      await convexServerCall("/orders/set-sign-in-link-status", {
        id: orderId,
        status: emailOutcome.linkStatus,
        // A resumed run may repeat the email step after a previous send; do
        // not turn a delivered link into a failure on that extra attempt.
        preserveSent: true,
      });
    });

    await step.run("trigger-onboarding", async () => {
      defer("trigger-onboarding", {
        function: onboardingFlow,
        data: {
          orderId,
          clerkId: resolvedUserId,
          packId,
          provider: "stripe",
        },
      });
    });

    // Required, not best-effort: if this write is lost the order stays in the
    // needs-attention list despite being fulfilled. Let the step fail so
    // Inngest retries it (the mutation is idempotent).
    await step.run("mark-done", async () => {
      await convexServerCall("/orders/set-fulfilment-state", {
        id: orderId,
        state: "done",
      });
    });

    return {
      success: true,
      orderId,
      sessionPackId: sessionPack._id,
      paymentId: payment._id,
    };
    } catch (error) {
      await step.run("mark-failed", async () => {
        await convexServerCall("/orders/set-fulfilment-state", {
          id: orderId,
          state: "failed",
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }).catch(() => undefined);

      await sendOpsAlert({
        severity: "critical",
        event: "fulfilment.failed",
        message: "Checkout fulfilment failed; the order needs recovery",
        source: "inngest:process-stripe-checkout",
        entityId: orderId,
        // Inngest retries the run; one alert per order window is enough.
        context: {
          orderId,
          provider: "stripe",
          error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
        },
      });
      throw error;
    }
  }
);
