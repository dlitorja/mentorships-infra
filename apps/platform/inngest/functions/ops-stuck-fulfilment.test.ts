import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../client", () => ({
  inngest: {
    createFunction: (
      _options: unknown,
      handler: (args: {
        step: { run: (name: string, fn: () => unknown) => unknown };
      }) => unknown
    ) => handler,
  },
}));

const { convexServerCall } = vi.hoisted(() => ({ convexServerCall: vi.fn() }));
const { sendOpsAlert } = vi.hoisted(() => ({ sendOpsAlert: vi.fn() }));

vi.mock("@/lib/convex-server-call", () => ({
  convexServerCall,
  ConvexServerCallError: class ConvexServerCallError extends Error {
    readonly status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = "ConvexServerCallError";
      this.status = status;
    }
  },
}));

vi.mock("@/lib/ops-alerts", () => ({ sendOpsAlert }));

vi.mock("@/lib/observability", () => ({
  reportError: vi.fn().mockResolvedValue(undefined),
}));

import { opsStuckFulfilmentCheck } from "./ops-stuck-fulfilment";

function inlineStep() {
  return { run: (_name: string, fn: () => unknown) => fn() };
}

function stuckOrder(id: string) {
  return {
    id,
    userId: "user_buyer",
    provider: "paypal",
    totalAmount: "20.00",
    currency: "usd",
    productId: "products_1",
    providerOrderId: "PAYPAL-1",
    fulfilmentState: "failed",
    fulfilmentError: "Product missing",
    createdAt: Date.now() - 30 * 60 * 1000,
    fulfilmentUpdatedAt: Date.now() - 20 * 60 * 1000,
  };
}

describe("opsStuckFulfilmentCheck", () => {
  beforeEach(() => {
    convexServerCall.mockReset();
    sendOpsAlert.mockReset();
    sendOpsAlert.mockResolvedValue({ sent: true });
  });

  it("alerts once per stuck order with a 24h dedupe window", async () => {
    convexServerCall.mockResolvedValueOnce([
      stuckOrder("orders_1"),
      stuckOrder("orders_2"),
    ]);

    const result = await (opsStuckFulfilmentCheck as any)({
      step: inlineStep(),
    });

    expect(result).toEqual({ checked: 2, alerted: 2 });
    expect(sendOpsAlert).toHaveBeenCalledTimes(2);
    expect(sendOpsAlert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        event: "fulfilment.stuck",
        entityId: "orders_1",
        dedupeKey: "fulfilment.stuck:orders_1",
        dedupeWindowMs: 24 * 60 * 60 * 1000,
      })
    );
    expect(sendOpsAlert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ entityId: "orders_2" })
    );
  });

  it("does nothing when every paid order is fulfilled", async () => {
    convexServerCall.mockResolvedValueOnce([]);

    const result = await (opsStuckFulfilmentCheck as any)({
      step: inlineStep(),
    });

    expect(result).toEqual({ checked: 0, alerted: 0 });
    expect(sendOpsAlert).not.toHaveBeenCalled();
  });

  it("pages through more than one batch so newer stuck orders still alert", async () => {
    const firstPage = Array.from({ length: 50 }, (_, i) =>
      stuckOrder(`orders_${i + 1}`)
    );
    convexServerCall
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([stuckOrder("orders_51")]);

    const result = await (opsStuckFulfilmentCheck as any)({
      step: inlineStep(),
    });

    expect(result).toEqual({ checked: 51, alerted: 51 });
    expect(sendOpsAlert).toHaveBeenCalledTimes(51);
    expect(convexServerCall).toHaveBeenNthCalledWith(
      2,
      "/orders/stuck-for-alert",
      expect.objectContaining({ offset: 50, limit: 50 })
    );
    expect(sendOpsAlert).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "orders_51" })
    );
  });

  it("does not count an alert that was deduped", async () => {
    convexServerCall.mockResolvedValueOnce([stuckOrder("orders_1")]);
    sendOpsAlert.mockResolvedValue({ sent: false, deduped: true });

    const result = await (opsStuckFulfilmentCheck as any)({
      step: inlineStep(),
    });

    expect(result).toEqual({ checked: 1, alerted: 0 });
  });
});
