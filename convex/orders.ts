import { query, mutation, internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { assertServiceKey } from "./lib/serviceAuth";
import {
  releaseHoldForOrder,
  reserveInventoryForOrder,
} from "./lib/inventory";
import type { Doc, Id } from "./_generated/dataModel";
import { isAdminUser } from "./admin";
import { collectUnfinishedPaidOrders } from "./opsAlerts";
import { enforceCheckoutCreateRateLimits } from "./rateLimits";

/**
 * Internal lookup for a single order by ID. Same shape as the public
 * `getOrderById`, but only callable from other Convex functions. The
 * refund action (`processRefundForAdmin`) reads the order via this
 * internal query so it can build the student-facing email after a
 * successful refund.
 */
export const getOrderByIdInternal = internalQuery({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.id);
  },
});

/** Fetches a single order by ID, returning null if unauthenticated. */
export const getOrderById = query({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Minimal public order status for client-facing success/cancel flows.
 *
 * Returns only `{ status, provider }` — the two fields the cancel route,
 * Stripe/PayPal success pages, and the Inngest payment processors need to
 * decide what to do next. The previous `getOrderByIdPublic` query exposed
 * the full order document (including `userId`, `packId`, `totalAmount`,
 * `currency`, provider-specific IDs, etc.) to any unauthenticated caller
 * who could guess an ID; this single replacement query closes that gap.
 */
export const getOrderPublicStatus = query({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) return null;
    return {
      status: order.status,
      provider: order.provider,
    } as const;
  },
});

/** Fetches all orders for a given user ID. */
export const getUserOrders = query({
  args: { userId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("orders")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .collect();
  },
});

/** Fetches all orders matching a given status. */
export const getOrdersByStatus = query({
  args: { status: v.union(v.literal("pending"), v.literal("paid"), v.literal("refunded"), v.literal("failed"), v.literal("canceled")) },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("orders")
      .withIndex("by_status", (q) => q.eq("status", args.status))
      .collect();
  },
});

/**
 * Fetches orders for the admin orders list, with server-side filtering.
 *
 * Both filters must be applied *before* pagination: the orders page previously
 * sent `status` to a route that dropped it (the response was the unfiltered
 * list) and searched only the rows already on screen, so "Refunded" and any
 * customer search lied about the dataset.
 *
 * - `status` is index-scoped via `by_status`, so a filtered view does not read
 *   the whole table.
 * - `search` matches a customer email substring or an order id; emails resolve
 *   to `userId`s first because orders store the id, not the address.
 *
 * `total` is the count of matching orders, not of the loaded page, so the
 * footer's "X of Z" is truthful.
 */
export const getOrdersForAdmin = query({
  args: {
    status: v.optional(
      v.union(
        v.literal("pending"),
        v.literal("paid"),
        v.literal("refunded"),
        v.literal("failed"),
        v.literal("canceled")
      )
    ),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    // This query returns every customer's orders and emails. It used to check
    // only that *some* identity was present, so any signed-in student could
    // call it directly and read the whole order book.
    if (!(await isAdminUser(ctx, identity.subject))) throw new Error("Forbidden");

    const limit = args.limit ?? 20;
    const offset = args.offset ?? 0;
    const search = args.search?.trim().toLowerCase() ?? "";

    // Status is applied first: it is index-scoped, so everything below works on
    // the smallest set we can get without reading the whole table.
    const scoped = args.status
      ? await ctx.db
          .query("orders")
          .withIndex("by_status", (q) => q.eq("status", args.status!))
          .collect()
      : await ctx.db.query("orders").collect();

    // Emails live on `users`; orders only carry the id. Resolve just the
    // customers that appear in the scoped orders rather than scanning every
    // registered user on each debounced keystroke.
    let matchedUserIds: Set<string> | null = null;
    if (search) {
      const candidateUserIds = Array.from(new Set(scoped.map((order) => order.userId)));
      const candidates = await Promise.all(
        candidateUserIds.map((userId) =>
          ctx.db.query("users").withIndex("by_userId", (q) => q.eq("userId", userId)).first()
        )
      );
      const resolvedCandidates = await Promise.all(
        candidates.map(async (user, index) => {
          if (user) return user;
          // Same clerkId fallback as the page join below.
          const userId = candidateUserIds[index];
          return await ctx.db
            .query("users")
            .withIndex("by_clerkId", (q) => q.eq("clerkId", userId))
            .first();
        })
      );
      matchedUserIds = new Set(
        resolvedCandidates.flatMap((user, index) => {
          if (!user) return [];
          const name = [user.firstName, user.lastName]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return user.email.toLowerCase().includes(search) || name.includes(search)
            ? [candidateUserIds[index]]
            : [];
        })
      );
    }

    const newestFirst = scoped.sort((a, b) => b._creationTime - a._creationTime);

    const matched = search
      ? newestFirst.filter(
          (order) =>
            order._id.toLowerCase().includes(search) ||
            (matchedUserIds?.has(order.userId) ?? false)
        )
      : newestFirst;

    const pageOrders = matched.slice(offset, offset + limit);

    // Batch the shared lookups for the page instead of one query per order.
    const pageUserIds = Array.from(new Set(pageOrders.map((order) => order.userId)));
    const pageUsers = await Promise.all(
      pageUserIds.map(async (userId) => {
        // `userId` is the Convex id convention, but rows created for a Clerk
        // subject before the guest-buyer upsert can only be linked by
        // `clerkId`. Try both so a paid order never renders as "Unknown".
        const byUserId = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .first();
        if (byUserId) return byUserId;
        return await ctx.db
          .query("users")
          .withIndex("by_clerkId", (q) => q.eq("clerkId", userId))
          .first();
      })
    );
    // Key both maps by the order's userId (the lookup key), not the user row's
    // own userId: a legacy row can be linked only through `clerkId`.
    const emailByUserId = new Map<string, string>();
    const nameByUserId = new Map<string, string>();
    pageUserIds.forEach((userId, index) => {
      const user = pageUsers[index];
      if (!user) return;
      if (user.email) emailByUserId.set(userId, user.email);
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
      if (name) nameByUserId.set(userId, name);
    });

    // Session packs are what a refund actually affects. Read them per customer
    // for the orders on this page (bounded by the page size) and filter to the
    // order's own payments. Stripe's guest fallback is the exception: it stores
    // the order under `"guest"` while fulfillment writes the pack under an
    // email-based userId, so those pages fall back to reading the pack table.
    // A `by_paymentId` index (staged) would remove that fallback.
    const packLookupUserIds = Array.from(new Set(pageOrders.map((order) => order.userId)));
    const packsByUserId = new Map<string, Doc<"sessionPacks">[]>();
    await Promise.all(
      packLookupUserIds.map(async (userId) => {
        const packs = await ctx.db
          .query("sessionPacks")
          .withIndex("by_userId", (q) => q.eq("userId", userId))
          .collect();
        packsByUserId.set(userId, packs);
      })
    );

    const hasGuestOrder = pageOrders.some((order) => order.userId === "guest");
    const guestPacks = hasGuestOrder
      ? await ctx.db.query("sessionPacks").collect()
      : [];

    const packsForOrder = (order: Doc<"orders">, paymentIds: Set<string>) => {
      // The table-wide read only exists for the guest order itself: its userId
      // does not match the pack's. Merging it into every order would show other
      // customers' packs twice, so it is scoped and de-duplicated by pack id.
      const candidates =
        order.userId === "guest"
          ? [...(packsByUserId.get(order.userId) ?? []), ...guestPacks]
          : (packsByUserId.get(order.userId) ?? []);

      const seen = new Set<string>();
      const packs: Doc<"sessionPacks">[] = [];
      for (const pack of candidates) {
        if (!pack.paymentId || !paymentIds.has(pack.paymentId as string)) continue;
        const id = pack._id as string;
        if (seen.has(id)) continue;
        seen.add(id);
        packs.push(pack);
      }
      return packs;
    };

    // Read each order's payments once; both the instructor set and the joined
    // packs below reuse them.
    const paymentsByOrderId = new Map<string, Doc<"payments">[]>();
    await Promise.all(
      pageOrders.map(async (order) => {
        const payments = await ctx.db
          .query("payments")
          .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
          .collect();
        paymentsByOrderId.set(order._id as string, payments);
      })
    );

    const pagePackInstructorIds = new Set<string>();
    for (const order of pageOrders) {
      const paymentIds = new Set(
        (paymentsByOrderId.get(order._id as string) ?? []).map((payment) => payment._id as string)
      );
      for (const pack of packsForOrder(order, paymentIds)) {
        pagePackInstructorIds.add(pack.instructorId as string);
      }
    }

    const packInstructors = await Promise.all(
      Array.from(pagePackInstructorIds).map((instructorId) =>
        ctx.db.get(instructorId as Id<"instructors">)
      )
    );
    const instructorById = new Map<string, Doc<"instructors">>();
    for (const doc of packInstructors) {
      if (doc) instructorById.set(doc._id as string, doc);
    }

    const ordersWithDetails = await Promise.all(
      pageOrders.map(async (order) => {
        const payments = paymentsByOrderId.get(order._id as string) ?? [];
        const paymentIds = new Set(payments.map((payment) => payment._id as string));

        const packs = await Promise.all(
          packsForOrder(order, paymentIds).map(async (pack) => {
            const instructor = instructorById.get(pack.instructorId as string);
            const seat = await ctx.db
              .query("seatReservations")
              .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
              .first();
            const workspace = seat
              ? await ctx.db
                  .query("workspaces")
                  .withIndex("by_seatReservationId", (q) =>
                    q.eq("seatReservationId", seat._id)
                  )
                  .first()
              : null;
            return {
              id: pack._id,
              instructorId: pack.instructorId,
              instructorName: instructor?.name ?? null,
              instructorSlug: instructor?.slug ?? null,
              totalSessions: pack.totalSessions,
              remainingSessions: pack.remainingSessions,
              status: pack.status,
              expiresAt: pack.expiresAt ?? null,
              seatId: seat?._id ?? null,
              seatStatus: seat?.status ?? null,
              workspaceId: workspace?._id ?? null,
              // Admin should not have to open the workspace to know a refund
              // ended it.
              workspaceName: workspace?.name ?? null,
              workspaceEndedAt: workspace?.endedAt ?? null,
            };
          })
        );

        return {
          id: order._id,
          userId: order.userId,
          userEmail: emailByUserId.get(order.userId) ?? null,
          userName: nameByUserId.get(order.userId) ?? null,
          status: order.status,
          provider: order.provider,
          totalAmount: order.totalAmount,
          currency: order.currency,
          productId: order.productId ?? null,
          providerOrderId: order.providerOrderId ?? null,
          providerStatus: order.providerStatus ?? null,
          fulfilmentState: order.fulfilmentState ?? null,
          fulfilmentError: order.fulfilmentError ?? null,
          checkoutAttempt: order.checkoutAttempt ?? null,
          signInLinkStatus: order.signInLinkStatus ?? null,
          signInLinkSentAt: order.signInLinkSentAt ?? null,
          failureCode: order.failureCode ?? null,
          failureMessage: order.failureMessage ?? null,
          failureDebugId: order.failureDebugId ?? null,
          createdAt: order._creationTime,
          packs,
          payments: payments.map((p) => ({
            id: p._id,
            provider: p.provider,
            providerPaymentId: p.providerPaymentId,
            amount: p.amount,
            currency: p.currency,
            status: p.status,
            refundedAmount: p.refundedAmount,
            providerRefundIds: p.providerRefundIds ?? [],
          })),
        };
      })
    );

    return {
      items: ordersWithDetails,
      total: matched.length,
      hasMore: offset + limit < matched.length,
    };
  },
});

export const getOrdersForAdminInternal = internalQuery({
  args: {
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 20;
    const offset = args.offset ?? 0;

    const orders = await ctx.db.query("orders").collect();

    const sortedOrders = orders.sort((a, b) => {
      const aTime = a._creationTime;
      const bTime = b._creationTime;
      return bTime - aTime;
    });

    const paginatedOrders = sortedOrders.slice(offset, offset + limit);

    const ordersWithDetails = await Promise.all(
      paginatedOrders.map(async (order) => {
        const user = await ctx.db
          .query("users")
          .withIndex("by_userId", (q) => q.eq("userId", order.userId))
          .first();

        const payments = await ctx.db
          .query("payments")
          .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
          .collect();

        // Pack/seat/workspace links so an admin can move from a stuck order to
        // the entitlement it should have created.
        const packs = [];
        for (const payment of payments) {
          const pack = await ctx.db
            .query("sessionPacks")
            .withIndex("by_paymentId", (q) => q.eq("paymentId", payment._id))
            .first();
          if (!pack) continue;

          const instructor = await ctx.db.get(pack.instructorId);
          const seat = await ctx.db
            .query("seatReservations")
            .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
            .first();
          const workspace = seat
            ? await ctx.db
                .query("workspaces")
                .withIndex("by_seatReservationId", (q) =>
                  q.eq("seatReservationId", seat._id)
                )
                .first()
            : null;

          packs.push({
            id: pack._id,
            instructorId: pack.instructorId,
            instructorName: instructor?.name ?? null,
            remainingSessions: pack.remainingSessions,
            totalSessions: pack.totalSessions,
            status: pack.status,
            seatId: seat?._id ?? null,
            workspaceId: workspace?._id ?? null,
          });
        }

        return {
          id: order._id,
          userId: order.userId,
          userEmail: user?.email ?? null,
          status: order.status,
          provider: order.provider,
          totalAmount: order.totalAmount,
          currency: order.currency,
          productId: order.productId ?? null,
          providerOrderId: order.providerOrderId ?? null,
          providerStatus: order.providerStatus ?? null,
          fulfilmentState: order.fulfilmentState ?? null,
          fulfilmentError: order.fulfilmentError ?? null,
          checkoutAttempt: order.checkoutAttempt ?? null,
          signInLinkStatus: order.signInLinkStatus ?? null,
          signInLinkSentAt: order.signInLinkSentAt ?? null,
          failureCode: order.failureCode ?? null,
          failureMessage: order.failureMessage ?? null,
          failureDebugId: order.failureDebugId ?? null,
          createdAt: order._creationTime,
          packs,
          payments: payments.map((p) => ({
            id: p._id,
            provider: p.provider,
            providerPaymentId: p.providerPaymentId,
            amount: p.amount,
            currency: p.currency,
            status: p.status,
            refundedAmount: p.refundedAmount,
            providerRefundIds: p.providerRefundIds ?? [],
          })),
        };
      })
    );

    return {
      items: ordersWithDetails,
      total: orders.length,
      hasMore: offset + limit < orders.length,
    };
  },
});

/**
 * Creates a new order with the given details.
 *
 * Orders are ALWAYS created as "pending" — the status arg was removed because
 * it allowed anyone to mint orders directly in the "paid" state, bypassing
 * Stripe/PayPal. Payment completion goes through `completeOrder`, which is
 * gated by the service key and only called from verified webhook handlers.
 */
const createOrderArgs = {
  userId: v.string(),
  provider: v.union(v.literal("stripe"), v.literal("paypal")),
  totalAmount: v.string(),
  currency: v.optional(v.string()),
  productId: v.optional(v.id("products")),
  /**
   * Reuse a pending order for the same user/provider/amount created within this
   * window. A double-submit (or a client retry) otherwise leaves two identical
   * failed/pending orders per click.
   */
  dedupeWindowMs: v.optional(v.number()),
  /**
   * Hold one sellable unit for this order in the same transaction. Without
   * this, two buyers can both pay for the last seat and one fulfilment fails
   * after the money has moved.
   */
  reserveInventory: v.optional(
    v.object({
      instructorId: v.id("instructors"),
      mentorshipType: v.union(v.literal("oneOnOne"), v.literal("group")),
    }),
  ),
  /**
   * Snapshot of the product at checkout. Fulfilment reads this instead of the
   * live product, so deactivating or editing a product after checkout cannot
   * strand an already-paid order.
   */
  productSnapshot: v.optional(
    v.object({
      name: v.optional(v.string()),
      price: v.string(),
      currency: v.string(),
      sessionsPerPack: v.number(),
      validityDays: v.number(),
      instructorId: v.optional(v.string()),
      mentorshipType: v.string(),
      paypalProductId: v.optional(v.string()),
    }),
  ),
  /**
   * Hashed, route-supplied checkout buyer key for the Tech Queue #74 pilot.
   * Optional so internal/test callers without a key remain unthrottled.
   */
  rateLimitBuyerKey: v.optional(v.string()),
};

export const createOrderInternal = internalMutation({
  args: createOrderArgs,
  handler: async (ctx, args) => {
    const currency = args.currency ?? "usd";
    const { dedupeWindowMs, reserveInventory, rateLimitBuyerKey, ...order } =
      args;

    if (rateLimitBuyerKey !== undefined) {
      await enforceCheckoutCreateRateLimits(ctx, rateLimitBuyerKey);
    }

    // The literal `guest` owner is shared by every failed Clerk fallback; never
    // dedupe across buyers.
    if (dedupeWindowMs && dedupeWindowMs > 0 && args.userId !== "guest") {
      const cutoff = Date.now() - dedupeWindowMs;
      // Include recent `failed` orders: a fast provider failure used to leave
      // the first attempt non-pending, so a second click created a second
      // failed order. Reusing and resetting it keeps one order (and one
      // provider idempotency key) per click.
      // Bound the read: pending orders are few, and only the newest failed
      // ones can fall inside the window. Collecting the buyer's whole history
      // made checkout work grow with every past purchase.
      const [pending, failed] = await Promise.all([
        ctx.db
          .query("orders")
          .withIndex("by_userId_status", (q) =>
            q.eq("userId", args.userId).eq("status", "pending")
          )
          .order("desc")
          .take(10),
        ctx.db
          .query("orders")
          .withIndex("by_userId_status", (q) =>
            q.eq("userId", args.userId).eq("status", "failed")
          )
          .order("desc")
          .take(10),
      ]);

      const match = [...pending, ...failed]
        .filter(
          (row) =>
            (row.status === "pending" || row.status === "failed") &&
            row.provider === args.provider &&
            row.totalAmount === args.totalAmount &&
            row.currency === currency &&
            row.productId === args.productId &&
            row._creationTime >= cutoff
        )
        .sort((a, b) => b._creationTime - a._creationTime)[0];

      if (match) {
        if (match.status === "failed") {
          await ctx.db.patch(match._id, {
            status: "pending",
            failureCode: undefined,
            failureMessage: undefined,
            failureDebugId: undefined,
          });
        }
        // Idempotent per order: a reused pending order keeps its hold, and a
        // reused failed order re-takes the unit it released on failure.
        if (reserveInventory) {
          await reserveInventoryForOrder(ctx, match._id, reserveInventory);
        }
        // Orders created before W4 have no snapshot; fill it on the retry.
        if (args.productSnapshot && !match.productSnapshot) {
          await ctx.db.patch(match._id, {
            productSnapshot: args.productSnapshot,
          });
        }
        if (match.fulfilmentState === undefined) {
          await ctx.db.patch(match._id, { fulfilmentState: "pending" });
        }
        return await ctx.db.get(match._id);
      }
    }

    const id = await ctx.db.insert("orders", {
      ...order,
      status: "pending",
      currency,
      // Explicit from birth so the recovery surface can distinguish a new
      // order whose worker never started from a legacy order (undefined),
      // which was fulfilled before W4 and must not flood the banner.
      fulfilmentState: "pending",
    });
    if (reserveInventory) {
      // Throws SOLD_OUT inside this transaction, so the order is not created.
      await reserveInventoryForOrder(ctx, id, reserveInventory);
    }
    return await ctx.db.get(id);
  },
});

/**
 * Marks an order as failed.
 *
 * PUBLIC (no service key required). Used by the checkout routes when a
 * Stripe/PayPal call throws — the order stays in the user's account as a
 * historical record of an attempted purchase.
 *
 * Why only "failed": every legitimate caller (4 checkout routes × 2
 * providers = 9 sites) passes `{id, status: "failed"}` and nothing else.
 * Allowing any other status from a public mutation would let an
 * unauthenticated caller with an order ID mark a pending order
 * "canceled", bypassing the service-key gate on `cancelOrder`. To
 * transition to "canceled", use `cancelOrder`. To transition to "paid"
 * or "refunded", use `completeOrder` / `refundOrder` (both gated).
 *
 * Terminal-state guard: orders already in "paid" or "refunded" cannot
 * be marked "failed" from this path.
 */
export const updateOrder = mutation({
  args: {
    id: v.id("orders"),
    status: v.optional(v.literal("failed")),
    failureCode: v.optional(v.string()),
    failureMessage: v.optional(v.string()),
    failureDebugId: v.optional(v.string()),
    /**
     * Trusted-server marker. Only a caller holding the service key may return
     * a pending order's inventory reservation. An unauthenticated caller can
     * still record the failure (historical order row), but cannot free a seat
     * whose provider checkout is still payable.
     */
    serviceKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");
    if (order.status === "paid" || order.status === "refunded") {
      throw new Error(
        `Cannot update order in terminal state "${order.status}"; use completeOrder/refundOrder for paid/refunded transitions.`,
      );
    }
    const { id, serviceKey, ...updates } = args;
    let trusted = false;
    if (serviceKey) {
      try {
        assertServiceKey(serviceKey);
        trusted = true;
      } catch {
        trusted = false;
      }
    }
    if (updates.status === "failed" && trusted) {
      // A failed checkout must return its reservation; a retry re-takes it.
      // Only the checkout route (which holds the service key) may do this.
      await releaseHoldForOrder(ctx, id, "checkout_failed");
    }
    await ctx.db.patch(id, {
      ...updates,
      failureCode: updates.failureCode?.slice(0, 120),
      failureMessage: updates.failureMessage?.slice(0, 500),
      failureDebugId: updates.failureDebugId?.slice(0, 200),
    });
    return await ctx.db.get(id);
  },
});

/**
 * Stores the provider-side reference for an order. Service-key only: the
 * checkout routes call it right after creating the Stripe session / PayPal
 * order, so support can match a stuck order to the provider dashboard and the
 * admin reconcile action can re-fetch it.
 */
export const setProviderOrderReference = internalMutation({
  args: {
    id: v.id("orders"),
    providerOrderId: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      providerOrderId: args.providerOrderId,
    });
    return await ctx.db.get(args.id);
  },
});

/**
 * Records the result of an admin reconciliation pass.
 */
export const recordReconciliation = internalMutation({
  args: {
    id: v.id("orders"),
    providerStatus: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      providerStatus: args.providerStatus,
      lastReconciledAt: Date.now(),
      reconcilingAt: undefined,
    });
    return await ctx.db.get(args.id);
  },
});

/**
 * Single-flight claim for the admin recovery action.
 *
 * Two admins clicking "Re-send fulfilment" produced two workers for the same
 * pending order; both could pass the status check and each decrement
 * inventory. The claim serialises recovery for `windowMs`, and the fulfilment
 * inventory write is independently idempotent per payment.
 */
/**
 * Records that a recovery was sent but the order never became paid (for
 * example because Inngest invoked a dead deployment). Keeps the order pending
 * while making the stuck state visible in Admin.
 */
export const recordFulfilmentError = internalMutation({
  args: {
    id: v.id("orders"),
    code: v.string(),
    message: v.string(),
    /** Provider debug/request id (PayPal `debug_id`), for support escalation. */
    debugId: v.optional(v.string()),
    /** Provider order id this failure describes (e.g. the PayPal order). */
    providerOrderId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    // The worker may have completed the order between the last poll and this
    // write; never stamp a failure onto a paid order.
    if (!order || order.status !== "pending") {
      return { recorded: false };
    }
    await ctx.db.patch(args.id, {
      failureCode: args.code.slice(0, 120),
      failureMessage: args.message.slice(0, 500),
      failureProviderOrderId: args.providerOrderId?.slice(0, 200),
      ...(args.debugId ? { failureDebugId: args.debugId.slice(0, 200) } : {}),
      reconcilingAt: undefined,
    });
    return { recorded: true };
  },
});

export const releaseReconciliation = internalMutation({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { reconcilingAt: undefined });
    return { released: true };
  },
});

export const claimReconciliation = internalMutation({
  args: { id: v.id("orders"), windowMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");

    const windowMs = args.windowMs ?? 120_000;
    if (
      order.reconcilingAt !== undefined &&
      Date.now() - order.reconcilingAt < windowMs
    ) {
      return { claimed: false };
    }

    await ctx.db.patch(args.id, { reconcilingAt: Date.now() });
    return { claimed: true };
  },
});

/**
 * Marks an order as paid.
 *
 * SERVER-ONLY: gated by the service key. Called from verified Stripe/PayPal
 * webhook handlers (Inngest) and the CONVEX_HTTP_KEY-protected HTTP actions.
 *
 * Terminal-state guard: an order that has already been refunded or canceled
 * must never flip back to `paid`. A replayed `capture.completed` (or a
 * webhook delivered after a refund) used to re-open fulfilment, which created
 * a second pack for money that had already been returned.
 *
 * `totalAmount` / `currency` are optional and let the caller reconcile the
 * order with what the provider actually charged. Stripe promotion codes make
 * the charged amount lower than the catalog price; the order is the record
 * revenue reporting reads, so it must match the payment.
 */
export const completeOrder = mutation({
  args: {
    id: v.id("orders"),
    serviceKey: v.string(),
    totalAmount: v.optional(v.string()),
    currency: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    assertServiceKey(args.serviceKey);

    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");

    if (order.status === "refunded" || order.status === "canceled") {
      // Terminal. Return the existing row unchanged so a replayed event is a
      // no-op instead of a state regression.
      return order;
    }

    const patch: {
      status: "paid";
      failureCode: undefined;
      failureMessage: undefined;
      failureDebugId: undefined;
      reconcilingAt: undefined;
      totalAmount?: string;
      currency?: string;
    } = {
      status: "paid",
      failureCode: undefined,
      failureMessage: undefined,
      failureDebugId: undefined,
      reconcilingAt: undefined,
    };

    if (args.totalAmount !== undefined) {
      const parsed = Number(args.totalAmount);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid order total: ${args.totalAmount}`);
      }
      patch.totalAmount = parsed.toFixed(2);
    }
    if (args.currency !== undefined) {
      const normalized = args.currency.trim().toLowerCase();
      if (!normalized) throw new Error("Invalid order currency");
      patch.currency = normalized;
    }

    // A successful fulfilment supersedes any earlier failure/recovery note.
    await ctx.db.patch(args.id, patch);
    return await ctx.db.get(args.id);
  },
});

/**
 * Marks an order as canceled.
 *
 * SERVER-ONLY: gated by the service key. The public checkout-cancel route
 * validates an HMAC-signed cancel token AND passes the service key; the
 * token check is at the route layer, the service-key check is at the
 * mutation layer. Without the key, no caller (including the cancel route)
 * could transition an order to "canceled".
 *
 * State guard: only orders currently in "pending" can be canceled.
 * Terminal-state orders (paid/refunded) cannot be re-canceled here;
 * use `refundOrder` for paid orders.
 */
export const cancelOrder = mutation({
  args: { id: v.id("orders"), serviceKey: v.string() },
  handler: async (ctx, args) => {
    assertServiceKey(args.serviceKey);
    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");
    if (order.status !== "pending") {
      throw new Error(
        `Cannot cancel order in status "${order.status}"; only "pending" orders can be canceled.`,
      );
    }
    await releaseHoldForOrder(ctx, args.id, "canceled");
    await ctx.db.patch(args.id, { status: "canceled" });
    return await ctx.db.get(args.id);
  },
});

/**
 * Cancels a pending order from the admin surface.
 *
 * Same state guard as `cancelOrder`, but without the service-key argument:
 * the bearer-gated HTTP route (`/orders/cancel`) is the trusted caller.
 */
export const cancelOrderInternal = internalMutation({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");
    if (order.status !== "pending") {
      throw new Error(
        `Cannot cancel order in status "${order.status}"; only "pending" orders can be canceled.`,
      );
    }
    await releaseHoldForOrder(ctx, args.id, "canceled");
    await ctx.db.patch(args.id, { status: "canceled" });
    return await ctx.db.get(args.id);
  },
});

/**
 * Marks an order as refunded.
 *
 * SERVER-ONLY: gated by the service key. Called from verified refund webhook
 * handlers (Inngest) and the CONVEX_HTTP_KEY-protected HTTP actions.
 *
 * State guard: only a `paid` order can be refunded. Refunding an already
 * refunded order is a no-op (webhook replays), and refunding a pending or
 * canceled order is a programming error — there is no money to return.
 */
export const refundOrder = mutation({
  args: { id: v.id("orders"), serviceKey: v.string() },
  handler: async (ctx, args) => {
    assertServiceKey(args.serviceKey);

    const order = await ctx.db.get(args.id);
    if (!order) throw new Error("Order not found");

    if (order.status === "refunded") return order;

    if (order.status !== "paid") {
      throw new Error(
        `Cannot refund an order in status "${order.status}"; only "paid" orders can be refunded.`,
      );
    }

    // No-op when the hold was consumed and the pack close-out already
    // returned the unit; returns the unit when no pack/seat exists.
    await releaseHoldForOrder(ctx, args.id, "refund");
    await ctx.db.patch(args.id, { status: "refunded" });
    return await ctx.db.get(args.id);
  },
});

/**
 * Soft-deletes an order by setting its deletedAt timestamp.
 *
 * SERVER-ONLY: gated by the service key. No current callers; kept for admin
 * tooling. Do not expose to clients without an admin check.
 */
export const deleteOrder = mutation({
  args: { id: v.id("orders"), serviceKey: v.string() },
  handler: async (ctx, args) => {
    assertServiceKey(args.serviceKey);
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

/**
 * One-shot migration helper (scripts/migrate-to-convex/04-migrate-orders.ts).
 *
 * SERVER-ONLY: gated by the service key. Accepts historical statuses including
 * "paid" because it replays real order history — never call this from clients.
 */
export const migrateOrder = mutation({
  args: {
    id: v.string(),
    userId: v.string(),
    status: v.union(v.literal("pending"), v.literal("paid"), v.literal("refunded"), v.literal("failed"), v.literal("canceled")),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    totalAmount: v.string(),
    currency: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
    serviceKey: v.string(),
  },
  handler: async (ctx, args) => {
    assertServiceKey(args.serviceKey);
    const existingById = await ctx.db
      .query("orders")
      .withIndex("by_userId", (q) => q.eq("userId", args.userId))
      .filter((q) => q.eq(q.field("status"), args.status))
      .first();

    const existing = await ctx.db
      .query("orders")
      .collect()
      .then((orders) => orders.find((o: any) => (o as any)._id === args.id || (o as any).id === args.id));

    if (existing) {
      const updates: Record<string, unknown> = {};
      if (args.status) updates.status = args.status;
      if (args.totalAmount) updates.totalAmount = args.totalAmount;
      if (args.currency) updates.currency = args.currency;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch((existing as any)._id, updates);
      }
      return { action: "updated", id: (existing as any)._id };
    }

    const insertResult = await ctx.db.insert("orders", {
      userId: args.userId,
      status: args.status,
      provider: args.provider,
      totalAmount: args.totalAmount,
      currency: args.currency ?? "usd",
    });

    return { action: "inserted", id: insertResult };
  },
});

/**
 * Aggregate fulfilment state for the checkout success page.
 *
 * The success page must not believe the provider redirect: PayPal returns an
 * approved-but-uncaptured order, and Stripe can redirect before the webhook
 * has created the pack. This query is the single read the page polls, and it
 * stops at the same place the funnel does — "is there a session pack yet?".
 *
 * Internal-only because it walks order → payment → pack → seat → workspace
 * with no per-user gate; the HTTP wrapper is capability-token style (the
 * Convex order id) and deliberately returns no PII.
 */
export const getCheckoutStatus = internalQuery({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) return null;

    const payments = await ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", order._id))
      .collect();

    const payment =
      payments.find((row) => row.status === "completed" || row.status === "refunded") ??
      payments[0] ??
      null;

    const pack = payment
      ? await ctx.db
          .query("sessionPacks")
          .withIndex("by_paymentId", (q) => q.eq("paymentId", payment._id))
          .first()
      : null;

    const seat = pack
      ? await ctx.db
          .query("seatReservations")
          .withIndex("by_sessionPackId", (q) => q.eq("sessionPackId", pack._id))
          .first()
      : null;

    const workspace = seat
      ? await ctx.db
          .query("workspaces")
          .withIndex("by_seatReservationId", (q) => q.eq("seatReservationId", seat._id))
          .first()
      : null;

    return {
      orderStatus: order.status,
      provider: order.provider,
      totalAmount: order.totalAmount,
      currency: order.currency,
      paymentStatus: payment?.status ?? null,
      packStatus: pack?.status ?? null,
      remainingSessions: pack?.remainingSessions ?? null,
      totalSessions: pack?.totalSessions ?? null,
      seatStatus: seat?.status ?? null,
      hasWorkspace: Boolean(workspace && workspace.deletedAt === undefined),
      // A capture failure leaves the order pending, so the success page cannot
      // tell a normal in-flight fulfilment from a rejected payment without
      // this. No PII: code/message/debug id only.
      failureCode: order.failureCode ?? null,
      failureMessage: order.failureMessage ?? null,
      failureDebugId: order.failureDebugId ?? null,
      failureProviderOrderId: order.failureProviderOrderId ?? null,
      signInLinkStatus: order.signInLinkStatus ?? null,
      signInLinkSentAt: order.signInLinkSentAt ?? null,
      /** Present once PR 3 wires checkout onboarding; null until then. */
      onboardingId: null,
    };
  },
});

// ---------------------------------------------------------------------------
// Fulfilment recovery (W4)
// ---------------------------------------------------------------------------

/**
 * Sets the explicit fulfilment state. `completeOrder` marks the money paid;
 * this tracks whether the entitlement actually exists. A later step must not
 * regress a `done` order (a retried worker or a stale failure).
 */
export const setFulfilmentState = internalMutation({
  args: {
    id: v.id("orders"),
    state: v.union(
      v.literal("pending"),
      v.literal("fulfilling"),
      v.literal("done"),
      v.literal("failed")
    ),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) return { updated: false };

    if (order.fulfilmentState === "done" && args.state !== "done") {
      return { updated: false, state: order.fulfilmentState };
    }

    await ctx.db.patch(args.id, {
      fulfilmentState: args.state,
      fulfilmentUpdatedAt: Date.now(),
      ...(args.state === "failed"
        ? { fulfilmentError: (args.error ?? "unknown").slice(0, 1000) }
        : { fulfilmentError: undefined }),
    });
    return { updated: true, state: args.state };
  },
});

/**
 * Advances the PayPal checkout attempt. A new attempt gets a fresh invoice id
 * and request id, so a retry after a failed fulfilment is not rejected as
 * `DUPLICATE_INVOICE_ID`. Only a pending order may bump.
 */
export const bumpCheckoutAttempt = internalMutation({
  args: { id: v.id("orders") },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) return { attempt: 0 };
    if (order.status !== "pending") {
      return { attempt: order.checkoutAttempt ?? 0 };
    }
    const attempt = (order.checkoutAttempt ?? 0) + 1;
    await ctx.db.patch(args.id, {
      checkoutAttempt: attempt,
      providerOrderId: undefined,
      providerStatus: undefined,
    });
    return { attempt };
  },
});

/**
 * Paid orders whose fulfilment has not completed after a grace period. These
 * are the "paid but no pack" rows the admin needs to see; every one is
 * recoverable through the reconcile route with `force`.
 */
export const getOrdersNeedingAttention = query({
  args: {
    limit: v.optional(v.number()),
    olderThanMs: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) throw new Error("Forbidden");

    // Read only the unfinished states through the compound index. Collecting
    // every paid order and filtering in memory would re-read the whole sales
    // history on each admin page load. Legacy orders have no state and are
    // deliberately excluded (they were fulfilled before the state existed).
    return (await collectUnfinishedPaidOrders(
      ctx,
      args.olderThanMs ?? 10 * 60 * 1000,
      args.limit ?? 50
    )).map((order) => ({
      id: order._id,
      userId: order.userId,
      provider: order.provider,
      totalAmount: order.totalAmount,
      currency: order.currency,
      productId: order.productId ?? null,
      providerOrderId: order.providerOrderId ?? null,
      fulfilmentState: order.fulfilmentState ?? null,
      fulfilmentError: order.fulfilmentError ?? null,
      createdAt: order._creationTime,
    }));
  },
});

/**
 * Stuck-order probe for the alert cron. Same selection as the Admin banner,
 * without the admin identity check (the caller is the Inngest task, which
 * authenticates to Convex with the HTTP key).
 */
export const getStuckOrdersForAlert = internalQuery({
  args: {
    olderThanMs: v.optional(v.number()),
    limit: v.optional(v.number()),
    /** Pagination for the cron so orders past the first page still alert. */
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return (await collectUnfinishedPaidOrders(
      ctx,
      args.olderThanMs ?? 10 * 60 * 1000,
      args.limit ?? 50,
      args.offset ?? 0
    )).map((order) => ({
      id: order._id,
      userId: order.userId,
      provider: order.provider,
      totalAmount: order.totalAmount,
      currency: order.currency,
      productId: order.productId ?? null,
      providerOrderId: order.providerOrderId ?? null,
      fulfilmentState: order.fulfilmentState ?? null,
      fulfilmentError: order.fulfilmentError ?? null,
      createdAt: order._creationTime,
      fulfilmentUpdatedAt: order.fulfilmentUpdatedAt ?? null,
    }));
  },
});

/**
 * Records whether the purchase confirmation carried a working sign-in link.
 * Written by both checkout workers after the email attempt and by the resend
 * endpoints, so the success page can offer a retry instead of relying on the
 * old dead `magic_link_failed` URL parameter.
 */
export const setSignInLinkStatus = internalMutation({
  args: {
    id: v.id("orders"),
    status: v.union(
      v.literal("sent"),
      v.literal("failed"),
      v.literal("skipped")
    ),
    sentAt: v.optional(v.number()),
    /**
     * Automatic worker re-runs must not downgrade a link that was already
     * delivered. The admin/resend paths leave this off so a failed resend is
     * still visible.
     */
    preserveSent: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const order = await ctx.db.get(args.id);
    if (!order) return { updated: false };

    if (
      args.preserveSent &&
      order.signInLinkStatus === "sent" &&
      args.status !== "sent"
    ) {
      return { updated: false, state: order.signInLinkStatus };
    }

    await ctx.db.patch(args.id, {
      signInLinkStatus: args.status,
      signInLinkSentAt:
        args.status === "sent" ? (args.sentAt ?? Date.now()) : undefined,
    });
    return { updated: true };
  },
});
