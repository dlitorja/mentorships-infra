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

/**
 * Find the product a session pack was purchased from by matching the
 * pack's *current* size to the product's `sessionsPerPack`.
 *
 * This match is only valid before a grant grows `totalSessions`. Refund
 * handlers used to run it at refund time (`sessionsPerPack ===
 * pack.totalSessions`), so a pack that grew from 4 to 5 could no longer
 * find its product and defaulted to one-on-one inventory even when the
 * student bought a group pack. Growth paths resolve the product first
 * and persist it on the pack (see `packProductFields`).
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

  // Prefer an active product so a retired duplicate with the same size
  // does not win, but fall back to any live match so a refund still
  // resolves after the purchased product was deactivated.
  return matches.find((product) => product.active) ?? matches[0] ?? null;
}

/**
 * Resolve the purchased product for a pack: the stored `productId` when
 * present, otherwise a size match against the instructor's products.
 */
export async function resolvePackProduct(
  ctx: GenericMutationCtx<DataModel>,
  pack: {
    instructorId: Id<"instructors">;
    totalSessions: number;
    productId?: Id<"products">;
  },
): Promise<Doc<"products"> | null> {
  if (pack.productId) {
    const stored = await ctx.db.get(pack.productId);
    if (stored) return stored;
  }
  return findPackProductBySize(ctx, pack);
}

/**
 * Product fields to persist on a pack before its size grows.
 *
 * Returns an empty object when the pack already records its mentorship
 * type (nothing to protect) or when no product matches the pack size.
 * Callers merge the result into the same patch that grows `totalSessions`.
 */
export async function packProductFields(
  ctx: GenericMutationCtx<DataModel>,
  pack: {
    instructorId: Id<"instructors">;
    totalSessions: number;
    productId?: Id<"products">;
    mentorshipType?: PackMentorshipType;
  },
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
