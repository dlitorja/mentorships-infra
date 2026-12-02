import { query, mutation, internalQuery, internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { writeAuditLog } from "./auditLog";
import { isAdminUser } from "./admin";

/** Fetches a payment by its ID, returning null if unauthenticated. */
export const getPaymentById = query({
  args: { id: v.id("payments") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }

    const payment = await ctx.db.get(args.id);
    if (!payment) return null;

    // This used to return any payment to any signed-in caller. The admin
    // refund route is the only consumer; keep it admin-only and let an order's
    // own customer read theirs.
    if (await isAdminUser(ctx, user.subject)) return payment;
    const order = await ctx.db.get(payment.orderId);
    return order?.userId === user.subject ? payment : null;
  },
});

/** Returns all payments for a given order. */
export const getOrderPayments = query({
  args: { orderId: v.id("orders") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", args.orderId))
      .collect();
  },
});

/** Finds a payment by its provider and provider-specific payment ID. */
export const getPaymentByProviderId = query({
  args: {
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    providerPaymentId: v.string(),
  },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("payments")
      .withIndex("by_provider_providerPaymentId", (q) =>
        q.eq("provider", args.provider).eq("providerPaymentId", args.providerPaymentId)
      )
      .first();
  },
});

/**
 * Identity-free lookup for the `CONVEX_HTTP_KEY`-gated
 * `/payments/get-by-provider-id` endpoint (platform refund workers).
 * They authenticate with the shared bearer, not a Clerk user token.
 */
export const getPaymentByProviderIdInternal = internalQuery({
  args: {
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    providerPaymentId: v.string(),
  },
  handler: async (ctx, args) => {
    return await ctx.db
      .query("payments")
      .withIndex("by_provider_providerPaymentId", (q) =>
        q.eq("provider", args.provider).eq("providerPaymentId", args.providerPaymentId)
      )
      .first();
  },
});

/** Finds a completed payment for an order by provider. Used by onboarding flow. */
export const getCompletedPaymentByOrderAndProvider = query({
  args: {
    orderId: v.id("orders"),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");

    const payments = await ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", args.orderId))
      .filter((q) =>
        q.and(
          q.eq(q.field("provider"), args.provider),
          q.eq(q.field("status"), "completed")
        )
      )
      .first();

    return payments;
  },
});

const createPaymentArgs = {
  orderId: v.id("orders"),
  provider: v.union(v.literal("stripe"), v.literal("paypal")),
  providerPaymentId: v.string(),
  amount: v.string(),
  currency: v.optional(v.string()),
  status: v.optional(v.union(v.literal("pending"), v.literal("completed"), v.literal("refunded"), v.literal("failed"))),
};

/**
 * Creates a payment record idempotently.
 *
 * Inngest retries the payment steps, so a retried create must return the
 * existing row for the same `(provider, providerPaymentId)` instead of
 * inserting a duplicate.
 */
export const createPaymentInternal = internalMutation({
  args: createPaymentArgs,
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("payments")
      .withIndex("by_provider_providerPaymentId", (q) =>
        q.eq("provider", args.provider).eq("providerPaymentId", args.providerPaymentId)
      )
      .first();
    if (existing) {
      return existing;
    }

    const id = await ctx.db.insert("payments", {
      ...args,
      currency: args.currency ?? "usd",
      status: args.status ?? "pending",
    });
    return await ctx.db.get(id);
  },
});

/** Updates a payment's status and/or refunded amount. */
export const updatePayment = internalMutation({
  args: {
    id: v.id("payments"),
    status: v.optional(v.union(v.literal("pending"), v.literal("completed"), v.literal("refunded"), v.literal("failed"))),
    refundedAmount: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/** Marks a payment as completed. */
export const completePayment = internalMutation({
  args: { id: v.id("payments") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { status: "completed" });
    return await ctx.db.get(args.id);
  },
});

const refundPaymentArgs = {
  id: v.id("payments"),
  refundedAmount: v.string(),
};

/** Marks a payment as refunded with the given refunded amount. */
export const refundPaymentInternal = internalMutation({
  args: refundPaymentArgs,
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, {
      status: "refunded",
      refundedAmount: args.refundedAmount,
    });
    return await ctx.db.get(args.id);
  },
});

/** Marks a payment as failed. */
export const failPayment = internalMutation({
  args: { id: v.id("payments") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { status: "failed" });
    return await ctx.db.get(args.id);
  },
});

/**
 * Internal lookup for a single payment by ID. Same shape as the
 * public `getPaymentById`, but only callable from other Convex
 * functions. The refund action (`processRefundForAdmin`) reads
 * the payment via this internal query so the caller is forced to
 * be a Convex function (and the admin gate happens in the caller).
 */
export const getPaymentByIdInternal = internalQuery({
  args: { id: v.id("payments") },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.id);
  },
});

/**
 * Resolves the Clerk subject of the calling admin, or throws. Shared by
 * the public and internal refund mutations so both enforce the same
 * gate.
 */
async function requireAdminActor(ctx: MutationCtx): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");
  if (!(await isAdminUser(ctx, identity.subject))) {
    throw new Error("Forbidden: Admin role required");
  }
  return identity.subject;
}

/**
 * Shared refund body for the admin refund mutations. Callers must have
 * already verified that the actor is an admin.
 *
 * Bumps `refundedAmount`, flips payment status `completed → refunded`
 * when fully refunded, flips order status `paid → refunded` when fully
 * refunded, and writes an audit log entry with the actor's Clerk
 * subject. Rejects non-positive or non-numeric amounts, and amounts
 * that would push the total refunded past the original payment.
 */
async function applyRefundCumulative(
  ctx: MutationCtx,
  actorId: string,
  args: { paymentId: Id<"payments">; refundAmount: string },
  actorRole: "admin" | "system" = "admin",
  providerRefundId?: string | null,
) {
  const payment = await ctx.db.get(args.paymentId);
  if (!payment) throw new Error("Payment not found");

  // Idempotent on the provider's refund id. Two concurrent admin submits
  // share the same provider idempotency key, so PayPal/Stripe return the SAME
  // refund object for both; without this guard the second call would add the
  // same amount to `refundedAmount` a second time — money moved once, ledger
  // said twice.
  if (
    providerRefundId &&
    (payment.providerRefundIds ?? []).includes(providerRefundId)
  ) {
    return payment;
  }

  if (payment.status === "refunded") {
    throw new Error("Payment has already been refunded");
  }

  // `Number()` (not `parseFloat`) so malformed inputs like "25.00junk"
  // are rejected outright instead of silently refunding 25.00.
  const originalAmount = Number(payment.amount);
  const priorRefunded = Number(payment.refundedAmount || "0");
  const delta = Number(args.refundAmount);

  if (!Number.isFinite(delta) || delta <= 0) {
    throw new Error(`Invalid refund amount: ${args.refundAmount}`);
  }
  if (!Number.isFinite(originalAmount) || !Number.isFinite(priorRefunded)) {
    throw new Error("Payment has a non-numeric amount; refusing to refund");
  }

  const newRefundedAmount = (priorRefunded + delta).toFixed(2);

  if (Number(newRefundedAmount) > originalAmount) {
    throw new Error(
      `Refund would exceed original amount (prior=${priorRefunded.toFixed(2)}, ` +
      `requested=${delta.toFixed(2)}, original=${originalAmount.toFixed(2)})`
    );
  }

  const isFullyRefunded = Number(newRefundedAmount) >= originalAmount;

  const providerRefundIds = providerRefundId
    ? Array.from(new Set([...(payment.providerRefundIds ?? []), providerRefundId]))
    : payment.providerRefundIds;

  await ctx.db.patch(args.paymentId, {
    status: isFullyRefunded ? "refunded" : "completed",
    refundedAmount: newRefundedAmount,
    ...(providerRefundIds !== undefined ? { providerRefundIds } : {}),
  });

  await ctx.db.patch(payment.orderId, {
    status: isFullyRefunded ? "refunded" : "paid",
  });

  await writeAuditLog(ctx, {
    actorId,
    actorRole,
    action: actorRole === "system" ? "provider_refund_completed" : "admin_refund_completed",
    targetType: "payment",
    targetId: args.paymentId,
    details: `Refunded ${args.refundAmount} of ${originalAmount} (new total refunded: ${newRefundedAmount})`,
    metadata: {
      orderId: payment.orderId,
      originalAmount: payment.amount,
      refundAmount: args.refundAmount,
      newRefundedAmount,
      fullyRefunded: isFullyRefunded,
    },
  });

  return await ctx.db.get(args.paymentId);
}

/**
 * Internal, admin-gated refund mutation. Used by
 * `convex/adminRefunds.ts` after the provider (Stripe / PayPal) refund
 * has already been issued.
 */
export const adminProcessRefundInternal = internalMutation({
  args: {
    paymentId: v.id("payments"),
    refundAmount: v.string(),
    providerRefundId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const actorId = await requireAdminActor(ctx);
    return await applyRefundCumulative(
      ctx,
      actorId,
      args,
      "admin",
      args.providerRefundId
    );
  },
});

/**
 * Admin-only refund bookkeeping for the admin refund routes. The
 * provider refund is issued by the route; this mutation records it.
 *
 * Historically this mutation checked only that the caller was signed
 * in, so any authenticated user could mark a payment refunded, and it
 * skipped the over-refund cap that `adminProcessRefundInternal`
 * enforced. Both mutations now share `applyRefundCumulative`.
 */
export const adminProcessRefund = mutation({
  args: {
    paymentId: v.id("payments"),
    refundAmount: v.string(),
    // Stripe / PayPal refund id, so the provider webhook echo of this same
    // refund dedupes instead of being counted a second time.
    providerRefundId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const actorId = await requireAdminActor(ctx);
    return await applyRefundCumulative(
      ctx,
      actorId,
      args,
      "admin",
      args.providerRefundId
    );
  },
});

/**
 * Records a provider-initiated refund (Stripe webhook) using the same
 * cumulative-amount rules as the admin path.
 *
 * No `ctx.auth` identity exists for a webhook, so this is internal-only and
 * reachable from the service-key HTTP route `/payments/apply-refund`. It must
 * never be exposed without the service key: it moves money-adjacent state.
 *
 * `refundAmount` is the DELTA for this event, computed by the caller from the
 * provider's cumulative `amount_refunded`. The caller must skip the call when
 * the delta is zero. The over-refund cap still protects a duplicate that slips
 * through: it throws instead of double-counting.
 */
export const applyProviderRefundInternal = internalMutation({
  args: {
    paymentId: v.id("payments"),
    refundAmount: v.string(),
  },
  handler: async (ctx, args) => {
    return await applyRefundCumulative(ctx, "stripe:webhook", args, "system");
  },
});

/** Soft-deletes a payment by setting its deletedAt timestamp. */
export const deletePayment = internalMutation({
  args: { id: v.id("payments") },
  handler: async (ctx, args) => {
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

export const migratePayment = internalMutation({
  args: {
    id: v.string(),
    orderId: v.id("orders"),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
    providerPaymentId: v.string(),
    amount: v.string(),
    currency: v.optional(v.string()),
    status: v.optional(v.union(v.literal("pending"), v.literal("completed"), v.literal("refunded"), v.literal("failed"))),
    refundedAmount: v.optional(v.string()),
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existingByProviderId = await ctx.db
      .query("payments")
      .withIndex("by_provider_providerPaymentId", (q) =>
        q.eq("provider", args.provider).eq("providerPaymentId", args.providerPaymentId)
      )
      .first();

    if (existingByProviderId) {
      const updates: Record<string, unknown> = {};
      if (args.status) updates.status = args.status;
      if (args.refundedAmount) updates.refundedAmount = args.refundedAmount;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existingByProviderId._id, updates);
      }
      return { action: "updated", id: existingByProviderId._id };
    }

    const insertResult = await ctx.db.insert("payments", {
      orderId: args.orderId,
      provider: args.provider,
      providerPaymentId: args.providerPaymentId,
      amount: args.amount,
      currency: args.currency ?? "usd",
      status: args.status ?? "pending",
      refundedAmount: args.refundedAmount ?? undefined,
    });

    return { action: "inserted", id: insertResult };
  },
});

/**
 * Provider refunds arrive with Stripe's CUMULATIVE refunded total, which is
 * the only concurrency-safe input: two deliveries of the same event both carry
 * the same total, and computing the delta inside this mutation means the second
 * one sees the first one's write and applies zero. Computing the delta in the
 * Inngest function from a stale read let two deliveries add the same amount.
 */
export const applyProviderRefundTotalInternal = internalMutation({
  args: {
    paymentId: v.id("payments"),
    refundedTotal: v.string(),
    /** Audit actor; lets a PayPal webhook be distinguished from Stripe's. */
    source: v.optional(
      v.union(v.literal("stripe:webhook"), v.literal("paypal:webhook"))
    ),
  },
  handler: async (ctx, args) => {
    const payment = await ctx.db.get(args.paymentId);
    if (!payment) throw new Error("Payment not found");

    const original = Number(payment.amount);
    const prior = Number(payment.refundedAmount || "0");
    const total = Number(args.refundedTotal);

    if (!Number.isFinite(total) || total < 0) {
      throw new Error(`Invalid cumulative refund amount: ${args.refundedTotal}`);
    }
    if (!Number.isFinite(original) || !Number.isFinite(prior)) {
      throw new Error("Payment has a non-numeric amount; refusing to refund");
    }

    const cappedTotal = Math.min(total, original);
    const delta = Math.round((cappedTotal - prior) * 100) / 100;

    if (delta <= 0) {
      return {
        payment,
        applied: 0,
        fullyRefunded: payment.status === "refunded",
      };
    }

    const updated = await applyRefundCumulative(
      ctx,
      args.source ?? "stripe:webhook",
      { paymentId: args.paymentId, refundAmount: delta.toFixed(2) },
      "system"
    );

    return {
      payment: updated,
      applied: delta,
      fullyRefunded: updated?.status === "refunded",
    };
  },
});

/**
 * Records one provider refund event exactly once, keyed by the provider's
 * refund id.
 *
 * PayPal's webhook echoes a refund created by the admin route, and the same
 * `refundId` can be delivered more than once. Adding its amount to
 * `refundedAmount` every time turned a recorded $50 partial into a $100 full
 * refund. Deduping on the id makes the echo a no-op and keeps concurrent
 * distinct refunds additive.
 */
export const applyProviderRefundEventInternal = internalMutation({
  args: {
    paymentId: v.id("payments"),
    refundId: v.string(),
    refundAmount: v.string(),
    source: v.optional(
      v.union(v.literal("stripe:webhook"), v.literal("paypal:webhook"))
    ),
  },
  handler: async (ctx, args) => {
    const payment = await ctx.db.get(args.paymentId);
    if (!payment) throw new Error("Payment not found");

    if ((payment.providerRefundIds ?? []).includes(args.refundId)) {
      return {
        payment,
        applied: 0,
        alreadyRecorded: true,
        fullyRefunded: payment.status === "refunded",
      };
    }

    const updated = await applyRefundCumulative(
      ctx,
      args.source ?? "paypal:webhook",
      { paymentId: args.paymentId, refundAmount: args.refundAmount },
      "system",
      args.refundId
    );

    return {
      payment: updated,
      applied: Number(args.refundAmount),
      alreadyRecorded: false,
      fullyRefunded: updated?.status === "refunded",
    };
  },
});

/** Internal, service-key read of a completed payment for an order + provider. */
export const getCompletedPaymentByOrderAndProviderInternal = internalQuery({
  args: {
    orderId: v.id("orders"),
    provider: v.union(v.literal("stripe"), v.literal("paypal")),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("payments")
      .withIndex("by_orderId", (q) => q.eq("orderId", args.orderId))
      .collect();
    return (
      rows.find(
        (row) => row.provider === args.provider && row.status === "completed"
      ) ?? null
    );
  },
});
