import { query, mutation, internalMutation } from "./_generated/server";
import type { MutationCtx } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";
import { Doc, Id } from "./_generated/dataModel";
import { isAdminUser } from "./admin";

/** Returns a single product by ID, or null if not authenticated. */
export const getProductById = query({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db.get(args.id);
  },
});

/** Returns all products belonging to a specific instructor. */
export const getInstructorProducts = query({
  args: { instructorId: v.id("instructors") },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("products")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/** Returns all products marked as active (requires auth). */
export const getActiveProducts = query({
  handler: async (ctx) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return [];
    }
    return await ctx.db
      .query("products")
      .withIndex("by_active", (q) => q.eq("active", true))
      .collect();
  },
});

/** Returns a product matching the given Stripe price ID. */
export const getProductByStripePriceId = query({
  args: { stripePriceId: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) {
      return null;
    }
    return await ctx.db
      .query("products")
      .withIndex("by_stripePriceId", (q) => q.eq("stripePriceId", args.stripePriceId))
      .first();
  },
});

/** Returns all active products without requiring authentication. */
export const getPublicActiveProducts = query({
  handler: async (ctx) => {
    return await ctx.db
      .query("products")
      .withIndex("by_active", (q) => q.eq("active", true))
      .collect();
  },
});

/** Returns a single product by ID without requiring authentication.
 * Ensures product is active and not soft-deleted.
 *
 * Deliberately does NOT check the instructor: the fulfilment workers use this
 * after money has been taken. If an instructor is deactivated between checkout
 * and fulfilment, a paid order must still be fulfilable (or refunded by an
 * admin), not stranded. New sales are gated by `getPurchasableProductById`.
 */
export const getPublicProductById = query({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const product = await ctx.db.get(args.id);
    if (!product) return null;
    if ((product as any).active === false) return null;
    if ((product as any).deletedAt) return null;
    return product;
  },
});

/**
 * Returns a single product by ID for PURCHASE, without authentication.
 *
 * This is the checkout resolver, not a display query. It enforces the full
 * sellable state:
 * - the product is active and not soft-deleted;
 * - its instructor exists, is not soft-deleted, and is accepting students
 *   (`isActive !== false`).
 *
 * `isListed` is deliberately NOT checked. Per D-6 it means "publicly
 * displayed", not "sellable": instructors who mentor privately are unlisted
 * but still take students, and existing students renew by direct link.
 */
export const getPurchasableProductById = query({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const product = await ctx.db.get(args.id);
    if (!product) return null;
    // Only allow purchasing active, non-deleted products
    if ((product as any).active === false) return null;
    if ((product as any).deletedAt) return null;

    // A product with no instructor cannot produce a pack (the fulfilment
    // workers require one), so it must not reach payment either. This also
    // covers legacy rows inserted without `instructorId`.
    if (!product.instructorId) return null;

    // The instructor must still be able to take students. A product can stay
    // `active` after its instructor is deactivated or deleted; without this
    // check that pack remained purchasable.
    let instructor: Doc<"instructors"> | null = null;
    try {
      instructor = await ctx.db.get(product.instructorId as Id<"instructors">);
    } catch {
      instructor = null;
    }
    if (!instructor) return null;
    if ((instructor as any).deletedAt) return null;
    if ((instructor as any).isActive === false) return null;

    return product;
  },
});

/** Returns products for a given instructor without requiring authentication.
 * Accepts an optional instructorId and returns [] when missing to avoid client arg errors.
 */
export const getProductsByInstructorId = query({
  args: { instructorId: v.optional(v.id("instructors")) },
  handler: async (ctx, args) => {
    if (!args.instructorId) return [];
    return await ctx.db
      .query("products")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();
  },
});

/**
 * Returns active products grouped by instructor ID for a batch of instructors.
 * This avoids N+1 queries when rendering admin instructor lists.
 *
 * Note: This fetches all active products once and filters in memory. For very
 * large product catalogs, denormalizing `productActiveOneOnOne` and
 * `productActiveGroup` flags onto the instructor document is the better long-term
 * fix.
 */
export const getProductsByInstructorIds = query({
  args: { instructorIds: v.array(v.id("instructors")) },
  handler: async (ctx, args) => {
    const instructorIdSet = new Set(args.instructorIds.map((id) => id as string));
    const products = await ctx.db
      .query("products")
      .withIndex("by_active", (q) => q.eq("active", true))
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .collect();

    const grouped = new Map<string, typeof products>();
    for (const product of products) {
      const instructorId = product.instructorId;
      if (!instructorId || !instructorIdSet.has(instructorId)) continue;
      if (!grouped.has(instructorId)) {
        grouped.set(instructorId, []);
      }
      grouped.get(instructorId)!.push(product);
    }

    return Object.fromEntries(grouped);
  },
});

/** Returns products for an instructor, optionally filtered by mentorship type (no auth). */
export const getProductsByInstructorAndType = query({
  args: {
    instructorId: v.optional(v.id("instructors")),
    mentorshipType: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.instructorId) return [];
    const products = await ctx.db
      .query("products")
      .withIndex("by_instructorId", (q) => q.eq("instructorId", args.instructorId))
      .collect();

    if (args.mentorshipType) {
      return products.filter((p) => p.mentorshipType === args.mentorshipType);
    }
    return products;
  },
});

/**
 * Returns a product with instructor info for the admin product routes.
 * Admin-only: the routes already gate on the admin role, and this
 * check keeps the query from being usable by any signed-in user.
 */
export const getProductForAdmin = query({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }

    const product = await ctx.db.get(args.id);
    if (!product) return null;

    let instructorName = "Unknown Instructor";
    if (product.instructorId) {
      const instructor = await ctx.db.get(product.instructorId as Id<"instructors">);
      if (instructor?.name) {
        instructorName = instructor.name;
      }
    }

    return {
      ...product,
      instructorName,
    };
  },
});

const createProductArgs = {
  instructorId: v.id("instructors"),
  title: v.string(),
  description: v.optional(v.string()),
  imageUrl: v.optional(v.string()),
  price: v.string(),
  currency: v.optional(v.string()),
  sessionsPerPack: v.optional(v.number()),
  validityDays: v.optional(v.number()),
  stripePriceId: v.optional(v.string()),
  stripeProductId: v.optional(v.string()),
  paypalProductId: v.optional(v.string()),
  mentorshipType: v.optional(v.string()),
  active: v.optional(v.boolean()),
};

export const createProductInternal = internalMutation({
  args: createProductArgs,
  handler: async (ctx, args) => {
    return await ctx.db.insert("products", {
      ...args,
      currency: args.currency ?? "usd",
      sessionsPerPack: args.sessionsPerPack ?? 4,
      validityDays: args.validityDays ?? 30,
      mentorshipType: args.mentorshipType ?? "one-on-one",
      active: args.active ?? true,
    });
  },
});

/** Creates a new product with the given details. Admin-only. */
export const createProduct = mutation({
  args: createProductArgs,
  handler: async (ctx, args): Promise<Id<"products">> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }
    return await ctx.runMutation(internal.products.createProductInternal, args);
  },
});

/** Updates an existing product's fields and returns the updated document. */
export const updateProduct = mutation({
  args: {
    id: v.id("products"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    price: v.optional(v.string()),
    sessionsPerPack: v.optional(v.number()),
    validityDays: v.optional(v.number()),
    stripePriceId: v.optional(v.string()),
    stripeProductId: v.optional(v.string()),
    paypalProductId: v.optional(v.string()),
    mentorshipType: v.optional(v.string()),
    active: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }
    const { id, ...updates } = args;
    await ctx.db.patch(id, updates);
    return await ctx.db.get(id);
  },
});

/** Soft-deletes a product by setting its deletedAt timestamp. */
export const deleteProduct = mutation({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }
    await ctx.db.patch(args.id, { deletedAt: Date.now() });
  },
});

/** Deactivates a product by setting active to false and returns the updated document. */
export const deactivateProduct = mutation({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }
    await ctx.db.patch(args.id, { active: false });
    return await ctx.db.get(args.id);
  },
});

/** Activates a product by setting active to true and returns the updated document. */
export const activateProduct = mutation({
  args: { id: v.id("products") },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    if (!(await isAdminUser(ctx, identity.subject))) {
      throw new Error("Forbidden: Admin role required");
    }
    await ctx.db.patch(args.id, { active: true });
    return await ctx.db.get(args.id);
  },
});

export const migrateProduct = internalMutation({
  args: {
    id: v.string(),
    instructorId: v.optional(v.string()),
    title: v.string(),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    price: v.string(),
    currency: v.optional(v.string()),
    sessionsPerPack: v.optional(v.number()),
    validityDays: v.optional(v.number()),
    stripePriceId: v.optional(v.string()),
    stripeProductId: v.optional(v.string()),
    paypalProductId: v.optional(v.string()),
    mentorshipType: v.optional(v.string()),
    active: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("products")
      .filter((q) => q.eq(q.field("stripePriceId"), args.stripePriceId ?? ""))
      .first();

    if (existing && args.stripePriceId) {
      const updates: Record<string, unknown> = {};
      if (args.title) updates.title = args.title;
      if (args.description) updates.description = args.description;
      if (args.imageUrl) updates.imageUrl = args.imageUrl;
      if (args.price) updates.price = args.price;
      if (args.currency) updates.currency = args.currency;
      if (args.sessionsPerPack) updates.sessionsPerPack = args.sessionsPerPack;
      if (args.validityDays) updates.validityDays = args.validityDays;
      if (args.paypalProductId) updates.paypalProductId = args.paypalProductId;
      if (args.mentorshipType) updates.mentorshipType = args.mentorshipType;
      if (args.active !== undefined) updates.active = args.active;

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(existing._id, updates);
      }
      return { action: "updated", id: existing._id };
    }

    const insertResult = await ctx.db.insert("products", {
      instructorId: args.instructorId ?? undefined,
      title: args.title,
      description: args.description ?? undefined,
      imageUrl: args.imageUrl ?? undefined,
      price: args.price,
      currency: args.currency ?? "usd",
      sessionsPerPack: args.sessionsPerPack ?? 4,
      validityDays: args.validityDays ?? 30,
      stripePriceId: args.stripePriceId ?? undefined,
      stripeProductId: args.stripeProductId ?? undefined,
      paypalProductId: args.paypalProductId ?? undefined,
      mentorshipType: args.mentorshipType ?? "one-on-one",
      active: args.active ?? true,
    });

    return { action: "inserted", id: insertResult };
  },
});

/** Admin listing with filters and pagination. Returns instructorName and createdAt timestamps. */
export const getProductsForAdmin = query({
  args: {
    search: v.optional(v.string()),
    instructorId: v.optional(v.string()),
    mentorshipType: v.optional(v.string()),
    active: v.optional(v.boolean()),
    hasStripe: v.optional(v.boolean()),
    hasPayPal: v.optional(v.boolean()),
    minPrice: v.optional(v.string()),
    maxPrice: v.optional(v.string()),
    createdAfter: v.optional(v.number()),
    createdBefore: v.optional(v.number()),
    limit: v.optional(v.number()),
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthorized");
    // Verify admin role like other admin queries
    const user = await ctx.db
      .query("users")
      .withIndex("by_userId", (q) => q.eq("userId", identity.subject))
      .first();
    if (user?.role !== "admin") {
      // Match getStudentsForAdmin behavior: return empty result for non-admins
      return { items: [], total: 0, hasMore: false };
    }
    // Base query: optional active filter
    let products = args.active === undefined
      ? await ctx.db.query("products").collect()
      : await ctx.db
          .query("products")
          .withIndex("by_active", (q) => q.eq("active", args.active!))
          .collect();

    // Filter by instructor
    if (args.instructorId) {
      products = products.filter((p) => p.instructorId === args.instructorId);
    }

    // Filter by mentorship type
    if (args.mentorshipType) {
      products = products.filter((p) => p.mentorshipType === args.mentorshipType);
    }

    // Search in title/description
    if (args.search && args.search.trim()) {
      const s = args.search.toLowerCase();
      products = products.filter((p) =>
        (p.title?.toLowerCase().includes(s) ?? false) ||
        (p.description?.toLowerCase().includes(s) ?? false)
      );
    }

    // Provider filters
    if (args.hasStripe !== undefined) {
      products = products.filter((p) => {
        const has = Boolean(p.stripePriceId || p.stripeProductId);
        return args.hasStripe ? has : !has;
      });
    }
    if (args.hasPayPal !== undefined) {
      products = products.filter((p) => {
        const has = Boolean(p.paypalProductId);
        return args.hasPayPal ? has : !has;
      });
    }

    // Price range (string amounts)
    if (args.minPrice) {
      const min = parseFloat(args.minPrice);
      if (!Number.isNaN(min)) {
        products = products.filter((p) => parseFloat(p.price) >= min);
      }
    }
    if (args.maxPrice) {
      const max = parseFloat(args.maxPrice);
      if (!Number.isNaN(max)) {
        products = products.filter((p) => parseFloat(p.price) <= max);
      }
    }

    // Created time window
    if (args.createdAfter) {
      products = products.filter((p) => p._creationTime >= args.createdAfter!);
    }
    if (args.createdBefore) {
      products = products.filter((p) => p._creationTime <= args.createdBefore!);
    }

    const total = products.length;

    // Sort by createdAt desc
    products.sort((a, b) => b._creationTime - a._creationTime);

    const limit = args.limit ?? 20;
    const offset = args.offset ?? 0;
    const pageItems = products.slice(offset, offset + limit);

    // Attach instructorName
    const items = await Promise.all(
      pageItems.map(async (p) => {
        let instructorName: string | null = null;
        if (p.instructorId) {
          // Some legacy products may have a non-Convex id string stored; guard the lookup
          try {
            const inst = await ctx.db.get(p.instructorId as unknown as Id<"instructors">);
            instructorName = inst?.name ?? null;
          } catch {
            instructorName = null;
          }
        }
        return {
          id: p._id,
          instructorId: p.instructorId ?? null,
          instructorName,
          title: p.title,
          description: p.description ?? null,
          imageUrl: p.imageUrl ?? null,
          price: p.price,
          currency: p.currency,
          sessionsPerPack: p.sessionsPerPack,
          validityDays: p.validityDays,
          mentorshipType: p.mentorshipType,
          stripePriceId: p.stripePriceId ?? null,
          stripeProductId: p.stripeProductId ?? null,
          paypalProductId: p.paypalProductId ?? null,
          active: p.active,
          createdAt: p._creationTime,
        };
      })
    );

    return { items, total, hasMore: offset + limit < total };
  },
});
