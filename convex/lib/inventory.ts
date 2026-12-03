import type { MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";

/**
 * Inventory reservation helpers.
 *
 * `oneOnOneInventory` / `groupInventory` are REMAINING SELLABLE units (D-1),
 * not capacity. A purchase path must therefore move the number exactly once:
 *
 *   reserve  (-1, on order creation)   → hold { status: "held" }
 *   consume  (0, at fulfilment)        → hold { status: "consumed" }
 *   release  (+1, once, on abandon/    → hold { status: "released" }
 *             expiry/seat release/
 *             refund)
 *
 * The hold row is the idempotency key, so a double-submit cannot take two
 * units and a refund/expiry cannot return two.
 */

// 30 minutes plus a 5-minute margin so a 30-minute Stripe session cannot
// outlive its reservation.
export const HOLD_TTL_MS = 35 * 60 * 1000;

export type InventoryType = "oneOnOne" | "group";

export type InventoryReservation = {
  instructorId: Id<"instructors">;
  mentorshipType: InventoryType;
};

export function inventoryField(type: InventoryType) {
  return type === "group" ? "groupInventory" : "oneOnOneInventory";
}

function inventoryValue(
  instructor: Doc<"instructors">,
  type: InventoryType
): number {
  return ((instructor[inventoryField(type)] as number | undefined) ?? 0);
}

async function findHold(ctx: MutationCtx, orderId: Id<"orders">) {
  return await ctx.db
    .query("inventoryHolds")
    .withIndex("by_orderId", (q) => q.eq("orderId", orderId))
    .first();
}

async function logChange(
  ctx: MutationCtx,
  args: {
    instructor: Doc<"instructors">;
    type: InventoryType;
    changeType:
      | "checkout_purchase"
      | "hold_reserved"
      | "hold_released"
      | "seat_released";
    oldValue: number;
    newValue: number;
    purchaseId: string;
    source: string;
  }
): Promise<void> {
  await ctx.db.insert("inventoryChangeLog", {
    instructorSlug: args.instructor.slug ?? String(args.instructor._id),
    mentorshipType: args.type,
    changeType: args.changeType,
    oldValue: args.oldValue,
    newValue: args.newValue,
    changedAt: Date.now(),
    source: args.source,
    purchaseId: args.purchaseId,
  });
}

/**
 * Reserves one unit for an order. Idempotent per order:
 * - an active hold is left alone;
 * - a consumed hold is left alone (the sale is already accounted for);
 * - a released/expired hold is re-taken if inventory is available.
 *
 * Throws `SOLD_OUT` when no unit is available; the caller maps that to 409.
 */
export async function reserveInventoryForOrder(
  ctx: MutationCtx,
  orderId: Id<"orders">,
  reservation: InventoryReservation
): Promise<{ reserved: boolean; reason?: "held" | "consumed" }> {
  const now = Date.now();
  const existing = await findHold(ctx, orderId);

  if (existing) {
    if (existing.status === "consumed") {
      return { reserved: false, reason: "consumed" };
    }
    if (existing.status === "held") {
      // The unit is still taken. If the TTL elapsed but the sweep has not
      // released it yet, extend it instead of decrementing a second time.
      if (existing.expiresAt <= now) {
        await ctx.db.patch(existing._id, { expiresAt: now + HOLD_TTL_MS });
      }
      return { reserved: false, reason: "held" };
    }
    // released: the unit was returned; fall through and re-reserve.
  }

  const instructor = await ctx.db.get(reservation.instructorId);
  if (!instructor) throw new Error("Instructor not found");

  const current = inventoryValue(instructor, reservation.mentorshipType);
  if (current <= 0) {
    throw new Error("SOLD_OUT");
  }

  await ctx.db.patch(instructor._id, {
    [inventoryField(reservation.mentorshipType)]: current - 1,
  });

  const expiresAt = now + HOLD_TTL_MS;

  if (existing) {
    await ctx.db.patch(existing._id, {
      // Same order, so the product (and therefore instructor/type) should be
      // unchanged; write them anyway so a reused order cannot point at a
      // stale reservation.
      instructorId: reservation.instructorId,
      mentorshipType: reservation.mentorshipType,
      status: "held",
      expiresAt,
      consumedAt: undefined,
      releasedReason: undefined,
    });
  } else {
    await ctx.db.insert("inventoryHolds", {
      orderId,
      instructorId: reservation.instructorId,
      mentorshipType: reservation.mentorshipType,
      status: "held",
      expiresAt,
      createdAt: now,
    });
  }

  await logChange(ctx, {
    instructor,
    type: reservation.mentorshipType,
    changeType: "hold_reserved",
    oldValue: current,
    newValue: current - 1,
    purchaseId: `hold:${orderId}:${now}`,
    source: "checkout_hold",
  });

  return { reserved: true };
}

/**
 * Returns a held unit when a checkout is abandoned, fails, or expires.
 * Only a `held` row is releasable: a consumed sale stays consumed, and a
 * released row is already accounted for.
 */
export async function releaseHoldForOrder(
  ctx: MutationCtx,
  orderId: Id<"orders">,
  reason: string
): Promise<{ released: boolean }> {
  const hold = await findHold(ctx, orderId);
  if (!hold || hold.status !== "held") return { released: false };

  const instructor = await ctx.db.get(hold.instructorId);
  if (instructor) {
    const current = inventoryValue(instructor, hold.mentorshipType);
    await ctx.db.patch(instructor._id, {
      [inventoryField(hold.mentorshipType)]: current + 1,
    });
    await logChange(ctx, {
      instructor,
      type: hold.mentorshipType,
      changeType: "hold_released",
      oldValue: current,
      newValue: current + 1,
      purchaseId: `hold-release:${orderId}:${Date.now()}`,
      source: reason,
    });
  }

  await ctx.db.patch(hold._id, { status: "released", releasedReason: reason });
  return { released: true };
}

/**
 * Re-targets a held reservation when the product's instructor or mentorship
 * type changed while checkout was open. Returns the old unit and takes the
 * new one in the same transaction; a missing unit in the new pool throws and
 * rolls the whole move back.
 */
async function moveHeldReservation(
  ctx: MutationCtx,
  hold: Doc<"inventoryHolds">,
  args: { instructorId: Id<"instructors">; type: InventoryType; purchaseId: string }
): Promise<void> {
  const oldInstructor = await ctx.db.get(hold.instructorId);
  const newInstructor = await ctx.db.get(args.instructorId);
  if (!oldInstructor || !newInstructor) throw new Error("Instructor not found");

  const oldCurrent = inventoryValue(oldInstructor, hold.mentorshipType);
  await ctx.db.patch(oldInstructor._id, {
    [inventoryField(hold.mentorshipType)]: oldCurrent + 1,
  });
  await logChange(ctx, {
    instructor: oldInstructor,
    type: hold.mentorshipType,
    changeType: "hold_released",
    oldValue: oldCurrent,
    newValue: oldCurrent + 1,
    purchaseId: `hold-move:${hold.orderId}:${Date.now()}`,
    source: "product_changed",
  });

  const newCurrent = inventoryValue(newInstructor, args.type);
  if (newCurrent <= 0) throw new Error("No inventory available");

  await ctx.db.patch(newInstructor._id, {
    [inventoryField(args.type)]: newCurrent - 1,
  });
  await logChange(ctx, {
    instructor: newInstructor,
    type: args.type,
    changeType: "checkout_purchase",
    oldValue: newCurrent,
    newValue: newCurrent - 1,
    purchaseId: args.purchaseId,
    source: "product_changed",
  });

  await ctx.db.patch(hold._id, {
    instructorId: args.instructorId,
    mentorshipType: args.type,
  });
}

/**
 * Turns a reservation into the sale at fulfilment. Does NOT decrement again.
 *
 * If the hold was released while the buyer was paying (TTL exceeded), this
 * re-acquires a unit when one is available and throws `No inventory
 * available` otherwise. That is the honest outcome for a payment that
 * arrives after the seat was resold; the caller (order recovery) decides
 * whether to refund.
 *
 * Orders created before the hold system have no row; those fall back to the
 * legacy decrement-once behaviour keyed on `purchaseId`.
 */
export async function consumeHoldForOrder(
  ctx: MutationCtx,
  args: {
    orderId: Id<"orders">;
    instructorId: Id<"instructors">;
    type: InventoryType;
    purchaseId: string;
  }
): Promise<{
  applied: boolean;
  reacquired?: boolean;
  legacy?: boolean;
  reason?: "terminal";
}> {
  const now = Date.now();
  const hold = await findHold(ctx, args.orderId);

  if (!hold) {
    return await legacyDecrementOnce(ctx, args);
  }

  if (hold.status === "consumed") {
    return { applied: false };
  }

  // The product's instructor or mentorship type can change while a checkout
  // is open. The pack the buyer receives uses the CURRENT product, so move
  // the reservation to that pool instead of consuming the old one.
  const typeChanged =
    hold.instructorId !== args.instructorId ||
    hold.mentorshipType !== args.type;

  if (hold.status === "held") {
    // The unit is still held (an expired-but-unswept row is still taken).
    // Consume it; do not decrement again. Write the sale row at fulfilment
    // with a zero delta so reporting keeps counting one checkout_purchase per
    // paid sale, not one per abandoned reservation.
    if (typeChanged) {
      await moveHeldReservation(ctx, hold, args);
    }
    await ctx.db.patch(hold._id, { status: "consumed", consumedAt: now });
    if (!typeChanged) {
      const instructor = await ctx.db.get(hold.instructorId);
      if (instructor) {
        const current = inventoryValue(instructor, hold.mentorshipType);
        await logChange(ctx, {
          instructor,
          type: hold.mentorshipType,
          changeType: "checkout_purchase",
          oldValue: current,
          newValue: current,
          purchaseId: args.purchaseId,
          source: "checkout",
        });
      }
    }
    return { applied: true, reacquired: false };
  }

  // Released: the sweep returned the unit and the seat may have been resold.
  // A refund/cancel can also release it while the worker is between steps;
  // that order is terminal, so do not take a unit for it again.
  const order = await ctx.db.get(hold.orderId);
  if (order?.status === "refunded" || order?.status === "canceled") {
    return { applied: false, reason: "terminal" };
  }

  // Take the pool the buyer is actually receiving (current product).
  const instructor = await ctx.db.get(args.instructorId);
  if (!instructor) throw new Error("Instructor not found");

  const current = inventoryValue(instructor, args.type);
  if (current <= 0) {
    throw new Error("No inventory available");
  }

  await ctx.db.patch(instructor._id, {
    [inventoryField(args.type)]: current - 1,
  });
  await ctx.db.patch(hold._id, {
    instructorId: args.instructorId,
    mentorshipType: args.type,
    status: "consumed",
    consumedAt: now,
    releasedReason: undefined,
  });
  await logChange(ctx, {
    instructor,
    type: args.type,
    changeType: "checkout_purchase",
    oldValue: current,
    newValue: current - 1,
    purchaseId: args.purchaseId,
    source: "checkout_reacquire",
  });

  return { applied: true, reacquired: true };
}

/**
 * Legacy path for orders created before `inventoryHolds` existed: decrement
 * once per payment, keyed on the same purchaseId the old worker used.
 */
async function legacyDecrementOnce(
  ctx: MutationCtx,
  args: {
    instructorId: Id<"instructors">;
    type: InventoryType;
    purchaseId: string;
  }
): Promise<{ applied: boolean; legacy: boolean }> {
  const prior = await ctx.db
    .query("inventoryChangeLog")
    .withIndex("by_purchaseId", (q) => q.eq("purchaseId", args.purchaseId))
    .first();
  if (prior) return { applied: false, legacy: true };

  const instructor = await ctx.db.get(args.instructorId);
  if (!instructor) throw new Error("Instructor not found");

  const current = inventoryValue(instructor, args.type);
  if (current <= 0) throw new Error("No inventory available");

  await ctx.db.patch(instructor._id, {
    [inventoryField(args.type)]: current - 1,
  });
  await logChange(ctx, {
    instructor,
    type: args.type,
    changeType: "checkout_purchase",
    oldValue: current,
    newValue: current - 1,
    purchaseId: args.purchaseId,
    source: "checkout",
  });

  return { applied: true, legacy: true };
}

/**
 * Returns a unit when a pack's seat is released for good (expiry sweep,
 * admin close, rollover, or refund close-out). Exactly once per pack, keyed
 * on `seat-release:<packId>`.
 *
 * - A consumed (or still-held) hold means the unit was taken; return it.
 * - A released hold already returned it; no-op.
 * - No hold: legacy packs fall back to the `checkout:<paymentId>` log row.
 * - Imported packs (no payment, no hold) return false: they never consumed
 *   inventory.
 */
export async function restoreInventoryForPack(
  ctx: MutationCtx,
  pack: Doc<"sessionPacks">,
  source: string
): Promise<boolean> {
  const releaseKey = `seat-release:${pack._id}`;
  const already = await ctx.db
    .query("inventoryChangeLog")
    .withIndex("by_purchaseId", (q) => q.eq("purchaseId", releaseKey))
    .first();
  if (already) return false;

  let hold: Doc<"inventoryHolds"> | null = null;
  if (pack.paymentId) {
    const payment = await ctx.db.get(pack.paymentId);
    if (payment) {
      hold = await findHold(ctx, payment.orderId);
    }
  }

  let shouldRestore = false;
  let legacyLog: Doc<"inventoryChangeLog"> | null = null;
  if (hold) {
    // A held unit was already taken (reservation) even if fulfilment had not
    // consumed it yet; return it. A released unit was already returned.
    shouldRestore = hold.status !== "released";
  } else if (pack.paymentId) {
    legacyLog = await ctx.db
      .query("inventoryChangeLog")
      .withIndex("by_purchaseId", (q) =>
        q.eq("purchaseId", `checkout:${pack.paymentId}`)
      )
      .first();
    shouldRestore = Boolean(legacyLog);
  }

  if (!shouldRestore) return false;

  const instructor = await ctx.db.get(pack.instructorId);
  if (!instructor) return false;

  // The legacy decrement logged which pool it reduced; prefer that over the
  // pack field, which may be missing on old rows (and defaulted to 1-on-1).
  const type: InventoryType = hold
    ? hold.mentorshipType
    : legacyLog?.mentorshipType ?? (pack.mentorshipType === "group" ? "group" : "oneOnOne");

  const current = inventoryValue(instructor, type);
  await ctx.db.patch(instructor._id, {
    [inventoryField(type)]: current + 1,
  });
  await logChange(ctx, {
    instructor,
    type,
    changeType: "seat_released",
    oldValue: current,
    newValue: current + 1,
    purchaseId: releaseKey,
    source,
  });

  if (hold && hold.status !== "released") {
    await ctx.db.patch(hold._id, { status: "released", releasedReason: source });
  }

  return true;
}
