import type { GenericMutationCtx } from "convex/server";
import type { DataModel, Doc, Id } from "../_generated/dataModel";

/**
 * Inventory-facing mentorship type stored on a session pack.
 *
 * Products store a human label ("one-on-one" / "group"), while the
 * inventory surface uses `oneOnOne` / `group`. A pack stores the
 * inventory-facing value so a refund can restore the purchased
 * inventory without re-deriving it from a product lookup.
 */
export type PackMentorshipType = "oneOnOne" | "group";

/** Normalize a product's `mentorshipType` to the value stored on a pack. */
export function toPackMentorshipType(
  mentorshipType: string | undefined | null,
): PackMentorshipType | undefined {
  if (!mentorshipType) return undefined;
  return mentorshipType === "group" ? "group" : "oneOnOne";
}

type PackLike = {
  instructorId: Id<"instructors">;
  totalSessions: number;
  productId?: Id<"products">;
  paymentId?: Id<"payments">;
};

/**
 * Resolve the product from the purchase record: payment → order →
 * `order.productId`.
 *
 * This is authoritative, unlike a size match: an instructor can sell a
 * group and a one-on-one pack of the same size, so `sessionsPerPack`
 * alone cannot say which one the student bought. Orders snapshot the
 * product at checkout (see the `productId` comment in `schema.ts`).
 */
async function findPurchasedProduct(
  ctx: GenericMutationCtx<DataModel>,
  paymentId: Id<"payments"> | undefined,
): Promise<Doc<"products"> | null> {
  if (!paymentId) return null;

  const payment = await ctx.db.get(paymentId);
  if (!payment) return null;

  const order = await ctx.db.get(payment.orderId);
  if (!order?.productId) return null;

  return await ctx.db.get(order.productId);
}

/**
 * Find the product a session pack was purchased from by matching the
 * pack's *current* size to the product's `sessionsPerPack`.
 *
 * This fallback is only meaningful when the purchase record is missing
 * (legacy packs) AND the instructor sells exactly one product of that
 * size. If two products share the size — e.g. a group 4-pack and a
 * one-on-one 4-pack — the match is ambiguous and this returns null rather
 * than guessing, because a wrong guess would be persisted as purchase
 * history and would misdirect a later refund.
 */
export async function findPackProductBySize(
  ctx: GenericMutationCtx<DataModel>,
  pack: { instructorId: Id<"instructors">; totalSessions: number },
): Promise<Doc<"products"> | null> {
  const products = await ctx.db
    .query("products")
    .withIndex("by_instructorId", (q) =>
      q.eq("instructorId", pack.instructorId),
    )
    .collect();

  const matches = products.filter(
    (product) =>
      product.deletedAt === undefined &&
      product.sessionsPerPack === pack.totalSessions,
  );

  return matches.length === 1 ? matches[0] : null;
}

/**
 * Resolve the purchased product for a pack: the stored `productId`, then
 * the purchase record, then an unambiguous size match.
 */
export async function resolvePackProduct(
  ctx: GenericMutationCtx<DataModel>,
  pack: PackLike,
): Promise<Doc<"products"> | null> {
  if (pack.productId) {
    const stored = await ctx.db.get(pack.productId);
    if (stored) return stored;
  }

  const purchased = await findPurchasedProduct(ctx, pack.paymentId);
  if (purchased) return purchased;

  return findPackProductBySize(ctx, pack);
}

/**
 * Product fields to persist on a pack before its size grows.
 *
 * Returns an empty object when the pack already records its mentorship
 * type (nothing to protect), when no product can be resolved, or when the
 * size fallback is ambiguous. Callers merge the result into the same
 * patch that grows `totalSessions`.
 */
export async function packProductFields(
  ctx: GenericMutationCtx<DataModel>,
  pack: PackLike & { mentorshipType?: PackMentorshipType },
): Promise<{
  productId?: Id<"products">;
  mentorshipType?: PackMentorshipType;
}> {
  if (pack.mentorshipType !== undefined) {
    return {};
  }

  const product = await resolvePackProduct(ctx, pack);
  if (!product) {
    return {};
  }

  const mentorshipType = toPackMentorshipType(product.mentorshipType);
  const fields: {
    productId?: Id<"products">;
    mentorshipType?: PackMentorshipType;
  } = {
    productId: pack.productId ?? product._id,
  };
  if (mentorshipType) {
    fields.mentorshipType = mentorshipType;
  }
  return fields;
}
