export type CheckoutPhase = "processing" | "ready" | "closed" | "failed" | "timeout";

/**
 * Marks that this tab already tried to capture this PayPal order. A page
 * reload remounts the component (resetting the in-memory guard), and re-firing
 * capture on load made a second provider call with a new debug id.
 */
export const CAPTURE_ATTEMPT_KEY = "paypal-capture-attempted:";
const CAPTURE_ERROR_KEY = "paypal-capture-error:";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/**
 * Returns true exactly once per tab for a given PayPal order. The caller must
 * still render the status poll on a reload; it just must not capture again.
 */
export function shouldAutoCapture(args: {
  isPayPalReturn: boolean;
  paypalOrderId: string | null | undefined;
  storage: StorageLike | null;
}): boolean {
  if (!args.isPayPalReturn || !args.paypalOrderId) return false;
  if (!args.storage) return true;

  try {
    const key = `${CAPTURE_ATTEMPT_KEY}${args.paypalOrderId}`;
    if (args.storage.getItem(key) === "1") return false;
    args.storage.setItem(key, "1");
    return true;
  } catch {
    return true;
  }
}

/**
 * A confirmed capture failure always wins over the status poll. After a failed
 * capture the Convex order stays `pending`, so the poll would otherwise keep
 * "Setting up your mentorship" (or "Check your email") on screen and hide the
 * failure from the buyer.
 */
export function effectiveCheckoutPhase(args: {
  captureError: string | null;
  capturePending: boolean;
  phase: CheckoutPhase;
}): CheckoutPhase {
  // Confirmed fulfilment wins: if PayPal captured the payment but the browser
  // lost the response, the webhook can still finish the order. The poll then
  // reports ready/closed, which must not be hidden by a stale capture error.
  if (args.phase === "ready" || args.phase === "closed") return args.phase;
  if (args.captureError) return "failed";
  if (args.capturePending) return "processing";
  return args.phase;
}

/**
 * Persists a capture failure for this tab so a reload does not show
 * "Check your email" for a payment that was declined. The order's own
 * `failureCode` is the cross-tab source of truth; this covers the window
 * before it is written (and a lost response).
 */
export function readCaptureError(
  storage: StorageLike | null,
  paypalOrderId: string
): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(`${CAPTURE_ERROR_KEY}${paypalOrderId}`);
  } catch {
    return null;
  }
}

export function writeCaptureError(
  storage: StorageLike | null,
  paypalOrderId: string,
  message: string
): void {
  if (!storage) return;
  try {
    storage.setItem(`${CAPTURE_ERROR_KEY}${paypalOrderId}`, message);
  } catch {
    // storage unavailable; the order failure record still covers reloads.
  }
}

export function clearCaptureError(
  storage: StorageLike | null,
  paypalOrderId: string
): void {
  if (!storage) return;
  try {
    storage.removeItem(`${CAPTURE_ERROR_KEY}${paypalOrderId}`);
  } catch {
    // ignore
  }
}
