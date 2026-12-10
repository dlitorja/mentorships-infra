import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";

const FAILED_PAYMENT_STATUS = v.union(
  v.literal("draft"),
  v.literal("sent"),
  v.literal("dismissed")
);

/**
 * Stripe failed-payment draft queue. Temporary: this table and its admin page
 * go away when Kajabi subscriptions end.
 */

async function requireStaff(
  ctx: QueryCtx | MutationCtx
): Promise<{ subject: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
    .first();
  if (!user || (user.role !== "admin" && user.role !== "support")) {
    throw new Error("Forbidden: admin or support role required");
  }
  return identity as { subject: string };
}

async function requireAdmin(
  ctx: QueryCtx | MutationCtx
): Promise<{ subject: string }> {
  const identity = await requireStaff(ctx);
  const user = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
    .first();
  if (user?.role !== "admin") {
    throw new Error("Forbidden: admin role required");
  }
  return identity;
}

/**
 * Idempotent upsert called by the Inngest failed-payment worker through the
 * bearer-auth HTTP endpoint. Dedupes on the Stripe invoice id so a webhook
 * retry does not create a second draft.
 */
export const upsertFromStripe = internalMutation({
  args: {
    invoiceId: v.string(),
    payerName: v.string(),
    payerEmail: v.string(),
    invoiceNumber: v.optional(v.string()),
    amountDue: v.number(),
    currency: v.string(),
    subscriptionId: v.optional(v.string()),
    offerName: v.optional(v.string()),
    failureCode: v.optional(v.string()),
    failureMessage: v.optional(v.string()),
    cardBrand: v.optional(v.string()),
    cardLast4: v.optional(v.string()),
    attemptCount: v.optional(v.number()),
    nextPaymentAttempt: v.optional(v.number()),
    hostedInvoiceUrl: v.optional(v.string()),
    draftSubject: v.string(),
    draftBody: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("stripeFailedPayments")
      .withIndex("by_invoiceId", (q) => q.eq("invoiceId", args.invoiceId))
      .first();

    if (existing) {
      return { id: existing._id, created: false, status: existing.status };
    }

    let studentId: Id<"users"> | undefined;
    const email = args.payerEmail.trim().toLowerCase();
    if (email) {
      const users = await ctx.db
        .query("users")
        .withIndex("by_email", (q) => q.eq("email", email))
        .collect();
      studentId = users.find((user) => user.deletedAt === undefined)?._id;
    }

    const now = Date.now();
    const id = await ctx.db.insert("stripeFailedPayments", {
      ...args,
      status: "draft",
      studentId,
      createdAt: now,
      updatedAt: now,
    });

    return { id, created: true, status: "draft" as const };
  },
});

export const list = query({
  args: { status: v.optional(FAILED_PAYMENT_STATUS) },
  handler: async (ctx, args) => {
    await requireStaff(ctx);
    return args.status
      ? await ctx.db
          .query("stripeFailedPayments")
          .withIndex("by_status_createdAt", (q) =>
            q.eq("status", args.status!)
          )
          .order("desc")
          .take(200)
      : await ctx.db
          .query("stripeFailedPayments")
          .withIndex("by_createdAt")
          .order("desc")
          .take(200);
  },
});

export const get = query({
  args: { id: v.id("stripeFailedPayments") },
  handler: async (ctx, args) => {
    await requireStaff(ctx);
    return await ctx.db.get(args.id);
  },
});

export const updateDraft = mutation({
  args: {
    id: v.id("stripeFailedPayments"),
    draftSubject: v.string(),
    draftBody: v.string(),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Not found");
    if (row.status !== "draft") throw new Error("Only drafts can be edited");
    const subject = args.draftSubject.trim();
    const body = args.draftBody.trim();
    if (!subject || !body) throw new Error("Subject and body are required");
    await ctx.db.patch(args.id, {
      draftSubject: subject.slice(0, 300),
      draftBody: body.slice(0, 10_000),
      updatedAt: Date.now(),
    });
    return { ok: true };
  },
});

export const markSent = mutation({
  args: {
    id: v.id("stripeFailedPayments"),
    resendMessageId: v.string(),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Not found");
    if (row.status === "sent") return { ok: true, alreadySent: true };
    await ctx.db.patch(args.id, {
      status: "sent",
      sentAt: Date.now(),
      resendMessageId: args.resendMessageId,
      updatedAt: Date.now(),
    });
    return { ok: true, alreadySent: false };
  },
});

export const dismiss = mutation({
  args: { id: v.id("stripeFailedPayments") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Not found");
    if (row.status === "sent") throw new Error("Cannot dismiss a sent draft");
    await ctx.db.patch(args.id, {
      status: "dismissed",
      updatedAt: Date.now(),
    });
    return { ok: true };
  },
});
