import { describe, expect, it } from "vitest";
import { canAcceptExistingSeat } from "./payments-helpers";

/**
 * The forced-fulfilment read-back path accepts an existing seat only while the
 * purchase is still fulfilable. A refund or rollover closes the pack and
 * releases the seat; continuing would email/onboard for returned money or
 * sessions that moved to a newer pack.
 */
describe("canAcceptExistingSeat", () => {
  const activeSeat = { status: "active" };
  const activePack = { status: "active" };

  it("accepts an active seat on a live pack", () => {
    expect(canAcceptExistingSeat(activeSeat, activePack)).toBe(true);
  });

  it("accepts a grace seat on a live pack", () => {
    expect(canAcceptExistingSeat({ status: "grace" }, activePack)).toBe(true);
  });

  it("rejects a released seat", () => {
    expect(canAcceptExistingSeat({ status: "released" }, activePack)).toBe(
      false
    );
  });

  it("rejects a refunded pack", () => {
    expect(
      canAcceptExistingSeat(activeSeat, { status: "refunded" })
    ).toBe(false);
  });

  it("rejects a pack closed by a refund even if its status is stale", () => {
    expect(
      canAcceptExistingSeat(activeSeat, {
        status: "active",
        refundClosedAt: Date.now(),
      })
    ).toBe(false);
  });

  it("rejects a pack rolled into a newer one", () => {
    expect(
      canAcceptExistingSeat(activeSeat, {
        status: "expired",
        rolledIntoPackId: "sessionPacks_newer",
      })
    ).toBe(false);
  });

  it("rejects a missing seat or pack", () => {
    expect(canAcceptExistingSeat(null, activePack)).toBe(false);
    expect(canAcceptExistingSeat(activeSeat, null)).toBe(false);
  });
});
