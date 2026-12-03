import type { MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { createNotification } from "../notificationsCenter";
import { restoreInventoryForPack } from "./inventory";

/**
 * The single seat-release path.
 *
 * Every lifecycle that frees a seat (hourly expiry sweep, admin close,
 * rollover, refund close-out) must go through this function, because
 * releasing a seat is also what returns its inventory unit. Before this,
 * four separate copies of "patch status: released" existed and none of them
 * restored inventory, so every departing student permanently cost the
 * instructor sellable capacity (A6 from the launch audit).
 *
 * `restoreInventoryForPack` is idempotent per pack, so a release that already
 * happened cannot return the unit twice.
 */
export async function notifySeatReleased(
  ctx: MutationCtx,
  seat: Pick<Doc<"seatReservations">, "_id" | "userId">
): Promise<void> {
  await createNotification(ctx, {
    userId: seat.userId,
    kind: "seat_released",
    title: "Your mentorship seat has ended",
    body: "You can rejoin at any time by purchasing a new session pack.",
    href: "/instructors",
    dedupeKey: `seat_released:${seat._id}`,
  });
}

export async function releaseSeatCore(
  ctx: MutationCtx,
  seatId: Id<"seatReservations">,
  opts: {
    /** End the seat's workspaces. `false` for the expiry sweep and rollover. */
    endWorkspaces?: boolean;
    /** Whether to return the inventory unit (default true). */
    restoreInventory?: boolean;
    /** Ledger source: `refund`, `expired`, `admin_close`, `rollover`, ... */
    reason?: string;
    /** Send the student "your seat has ended". Off for a renewal rollover. */
    notify?: boolean;
  } = {}
): Promise<{ released: boolean; inventoryRestored: boolean }> {
  const seat = await ctx.db.get(seatId);
  if (!seat || seat.status === "released") {
    return { released: false, inventoryRestored: false };
  }

  await ctx.db.patch(seatId, { status: "released" });

  if (opts.endWorkspaces !== false) {
    const workspaces = await ctx.db
      .query("workspaces")
      .withIndex("by_seatReservationId", (q) =>
        q.eq("seatReservationId", seatId)
      )
      .collect();
    for (const workspace of workspaces) {
      await ctx.db.patch(workspace._id, { endedAt: Date.now() });
    }
  }

  if (opts.notify !== false) {
    await notifySeatReleased(ctx, seat);
  }

  let inventoryRestored = false;
  if (opts.restoreInventory !== false) {
    const pack = await ctx.db.get(seat.sessionPackId);
    if (pack) {
      inventoryRestored = await restoreInventoryForPack(
        ctx,
        pack,
        opts.reason ?? "seat_released"
      );
    }
  }

  return { released: true, inventoryRestored };
}
