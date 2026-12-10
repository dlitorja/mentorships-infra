import { internalMutation, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";

const FAILED_PAYMENT_STATUS = v.union(
  v.literal("draft"),
  v.literal("sending"),
  v.literal("sent"),
  v.literal("dismissed")
);

/**
 * Stripe failed-payment draft queue. Temporary: this table and its admin page
 * go away when Kajabi subscriptions end.
 */

const SEND_CLAIM_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * Resolve a caller's role the same way the rest of the admin surface does:
 * first by `userId`, then by `clerkId`. Some admin rows are linked only by
 * `clerkId`, and checking one index made those admins fail every operation.
 */
async function roleForSubject(
  ctx: QueryCtx | MutationCtx,
  subject: string
): Promise<string | undefined> {
  const byUserId = await ctx.db
    .query("users")
    .withIndex("by_userId", (q) => q.eq("userId", subject))
    .first();
  const byClerkId = await ctx.db
    .query("users")
    .withIndex("by_clerkId", (q) => q.eq("clerkId", subject))
    .first();

  const activeUserId = byUserId?.deletedAt === undefined ? byUserId : undefined;
  const activeClerkId =
    byClerkId?.deletedAt === undefined ? byClerkId : undefined;

  // Mirror getMyRole: an admin role on EITHER row is admin, even when the
  // primary row (by userId) is a student. Otherwise fall through to the first
  // row's role, preferring by userId.
  if (activeUserId?.role === "admin" || activeClerkId?.role === "admin") {
    return "admin";
  }
  return activeUserId?.role ?? activeClerkId?.role;
}

async function requireStaff(
  ctx: QueryCtx | MutationCtx
): Promise<{ subject: string; role: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");
  const role = await roleForSubject(ctx, identity.subject);
  if (role !== "admin" && role !== "support") {
    throw new Error("Forbidden: admin or support role required");
  }
  return { subject: identity.subject, role };
}

async function requireAdmin(
  ctx: QueryCtx | MutationCtx
): Promise<{ subject: string; role: string }> {
  const identity = await requireStaff(ctx);
  if (identity.role !== "admin") {
    throw new Error("Forbidden: admin role required");
  }
  return identity;
}

function claimIsActive(row: { sendClaimedAt?: number }): boolean {
  return (
    typeof row.sendClaimedAt === "number" &&
    Date.now() - row.sendClaimedAt < SEND_CLAIM_TIMEOUT_MS
  );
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

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const updateDraft = mutation({
  args: {
    id: v.id("stripeFailedPayments"),
    draftSubject: v.string(),
    draftBody: v.string(),
    /**
     * Optional so existing callers keep working. Stripe does not always
     * include a payer email; without this an admin cannot send the draft and
     * has no way to add the recipient.
     */
    payerEmail: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Not found");
    if (row.status !== "draft") throw new Error("Only drafts can be edited");
    if (claimIsActive(row)) {
      throw new Error("A send is in progress; the draft is locked");
    }
    const subject = args.draftSubject.trim();
    const body = args.draftBody.trim();
    if (!subject || !body) throw new Error("Subject and body are required");

    const email =
      args.payerEmail === undefined
        ? undefined
        : args.payerEmail.trim().toLowerCase();
    if (email !== undefined && !EMAIL_PATTERN.test(email)) {
      throw new Error("A valid recipient email is required");
    }

    await ctx.db.patch(args.id, {
      draftSubject: subject.slice(0, 300),
      draftBody: body.slice(0, 10_000),
      ...(email !== undefined ? { payerEmail: email } : {}),
      // Clear a stale claim so it cannot block this edit later.
      sendClaimedAt: undefined,
      updatedAt: Date.now(),
    });
    return { ok: true };
  },
});

/**
 * Claim a draft and freeze the copy about to be sent. The returned snapshot is
 * what the caller must email, so a concurrent edit can never change what the
 * payer received. Edits, dismissals, and duplicate sends are blocked while the
 * claim is fresh; a stale claim is retryable.
 */
export const claimForSend = mutation({
  args: { id: v.id("stripeFailedPayments") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) return { ok: false as const, reason: "not_found" as const };
    if (row.status === "sent") {
      return {
        ok: false as const,
        reason: "sent" as const,
        resendMessageId: row.resendMessageId,
      };
    }
    if (row.status === "sending") {
      if (claimIsActive(row)) {
        return { ok: false as const, reason: "sending" as const };
      }
      // A previous attempt crashed or failed to record. Reclaim the same
      // frozen copy; the stable Resend key makes redelivery idempotent.
      const now = Date.now();
      await ctx.db.patch(args.id, { sendClaimedAt: now, updatedAt: now });
      return {
        ok: true as const,
        subject: row.draftSubject,
        body: row.draftBody,
        payerEmail: row.payerEmail,
        invoiceId: row.invoiceId,
      };
    }
    if (row.status !== "draft") {
      return { ok: false as const, reason: row.status };
    }
    if (claimIsActive(row)) {
      return { ok: false as const, reason: "sending" as const };
    }
    if (!row.payerEmail.trim()) {
      return { ok: false as const, reason: "no_email" as const };
    }

    const now = Date.now();
    await ctx.db.patch(args.id, {
      // `sending` keeps a sent-but-unrecorded email out of the editable draft
      // queue until it is reconciled.
      status: "sending",
      sendClaimedAt: now,
      updatedAt: now,
    });

    return {
      ok: true as const,
      subject: row.draftSubject,
      body: row.draftBody,
      payerEmail: row.payerEmail,
      invoiceId: row.invoiceId,
    };
  },
});

/** Releases a claim after a failed send so the draft can be retried. */
export const releaseSendClaim = mutation({
  args: { id: v.id("stripeFailedPayments") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const row = await ctx.db.get(args.id);
    if (!row) throw new Error("Not found");
    if (row.status === "sending") {
      await ctx.db.patch(args.id, {
        status: "draft",
        sendClaimedAt: undefined,
        updatedAt: Date.now(),
      });
      return { ok: true };
    }
    if (row.status !== "draft") return { ok: true };
    await ctx.db.patch(args.id, {
      sendClaimedAt: undefined,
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
      sendClaimedAt: undefined,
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
    if (claimIsActive(row)) {
      throw new Error("A send is in progress; the draft is locked");
    }
    await ctx.db.patch(args.id, {
      status: "dismissed",
      sendClaimedAt: undefined,
      updatedAt: Date.now(),
    });
    return { ok: true };
  },
});
