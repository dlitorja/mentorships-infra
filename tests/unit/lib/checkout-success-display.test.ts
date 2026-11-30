import { describe, expect, it } from "vitest";
import {
  CAPTURE_ATTEMPT_KEY,
  clearCaptureError,
  effectiveCheckoutPhase,
  readCaptureError,
  shouldAutoCapture,
  writeCaptureError,
} from "../../../apps/platform/app/checkout/success/display";

function fakeStorage(): Pick<Storage, "getItem" | "setItem"> & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
}

describe("shouldAutoCapture", () => {
  it("captures once per tab and order", () => {
    const storage = fakeStorage();
    const args = {
      isPayPalReturn: true,
      paypalOrderId: "8TA02513C0188415R",
      storage,
    };

    expect(shouldAutoCapture(args)).toBe(true);
    expect(storage.data.get(`${CAPTURE_ATTEMPT_KEY}8TA02513C0188415R`)).toBe("1");
    // A reload sees the marker and must not fire a second capture.
    expect(shouldAutoCapture(args)).toBe(false);
  });

  it("tracks different orders independently", () => {
    const storage = fakeStorage();
    expect(
      shouldAutoCapture({
        isPayPalReturn: true,
        paypalOrderId: "order_a",
        storage,
      })
    ).toBe(true);
    expect(
      shouldAutoCapture({
        isPayPalReturn: true,
        paypalOrderId: "order_b",
        storage,
      })
    ).toBe(true);
  });

  it("never captures on a non-PayPal return or without an order id", () => {
    const storage = fakeStorage();
    expect(
      shouldAutoCapture({ isPayPalReturn: false, paypalOrderId: "order_a", storage })
    ).toBe(false);
    expect(
      shouldAutoCapture({ isPayPalReturn: true, paypalOrderId: null, storage })
    ).toBe(false);
  });

  it("falls back to one attempt when storage is unavailable", () => {
    expect(
      shouldAutoCapture({
        isPayPalReturn: true,
        paypalOrderId: "order_a",
        storage: null,
      })
    ).toBe(true);
  });
});

describe("effectiveCheckoutPhase", () => {
  it("a capture failure wins over a pending order's processing phase", () => {
    expect(
      effectiveCheckoutPhase({
        captureError: "The payment was not captured.",
        capturePending: false,
        phase: "processing",
      })
    ).toBe("failed");
  });

  it("confirmed fulfilment overrides a stale capture error", () => {
    // PayPal captured, but the browser lost the response; the webhook finished
    // the order. The poll's ready/closed state is authoritative.
    expect(
      effectiveCheckoutPhase({
        captureError: "We could not complete the PayPal payment.",
        capturePending: false,
        phase: "ready",
      })
    ).toBe("ready");
    expect(
      effectiveCheckoutPhase({
        captureError: "We could not complete the PayPal payment.",
        capturePending: false,
        phase: "closed",
      })
    ).toBe("closed");
  });

  it("shows processing while a retry is in flight", () => {
    expect(
      effectiveCheckoutPhase({
        captureError: null,
        capturePending: true,
        phase: "failed",
      })
    ).toBe("processing");
  });

  it("passes the poll phase through when capture has no error", () => {
    expect(
      effectiveCheckoutPhase({
        captureError: null,
        capturePending: false,
        phase: "ready",
      })
    ).toBe("ready");
  });
});

describe("capture error persistence", () => {
  it("round-trips a failure per PayPal order", () => {
    const storage = fakeStorage();
    writeCaptureError(storage, "order_a", "PayPal declined this payment method.");
    expect(readCaptureError(storage, "order_a")).toBe(
      "PayPal declined this payment method."
    );
    expect(readCaptureError(storage, "order_b")).toBeNull();

    clearCaptureError(storage, "order_a");
    expect(readCaptureError(storage, "order_a")).toBeNull();
  });

  it("is null without storage", () => {
    expect(readCaptureError(null, "order_a")).toBeNull();
  });
});
