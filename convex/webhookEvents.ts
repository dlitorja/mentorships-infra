import { internalMutation } from "./_generated/server";
import { v } from "convex/values";

const provider = v.union(
  v.literal("stripe"),
  v.literal("paypal"),
  v.literal("daily")
);

const status = v.union(
  v.literal("processed"),
  v.literal("dispatch_failed")
);

/**
 * Records a provider webhook delivery. The provider event id is the
 * idempotency key: the read-then-insert runs in one Convex transaction, so
 * two concurrent deliveries of the same event cannot both be recorded.
 *
 * Called from the Stripe/PayPal routes through the service-key HTTP wrapper.
 * A recording failure must never block delivery; the routes treat a null
 * result as "undeduped, keep going".
 */
export const record = internalMutation({
  args: {
    provider,
    providerEventId: v.string(),
    type: v.string(),
    orderId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("webhookEvents")
      .withIndex("by_provider_eventId", (q) =>
        q
          .eq("provider", args.provider)
          .eq("providerEventId", args.providerEventId)
      )
      .first();

    if (existing) {
      return {
        duplicate: true as const,
        id: existing._id,
        status: existing.status,
      };
    }

    const id = await ctx.db.insert("webhookEvents", {
      provider: args.provider,
      providerEventId: args.providerEventId,
      type: args.type,
      status: "received",
      receivedAt: Date.now(),
      ...(args.orderId ? { orderId: args.orderId } : {}),
    });

    return { duplicate: false as const, id, status: "received" as const };
  },
});

/** Marks a delivery processed, or records why dispatch failed. */
export const markProcessed = internalMutation({
  args: {
    id: v.id("webhookEvents"),
    status,
    errorSummary: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.id);
    if (!row) return { updated: false };

    await ctx.db.patch(args.id, {
      status: args.status,
      processedAt: Date.now(),
      ...(args.errorSummary
        ? { errorSummary: args.errorSummary.slice(0, 500) }
        : {}),
    });
    return { updated: true };
  },
});
