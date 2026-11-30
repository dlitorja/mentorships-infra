export type CheckoutPhase = "processing" | "ready" | "closed" | "failed" | "timeout";

/**
 * Marks that this tab already tried to capture this PayPal order. A page
 * reload remounts the component (resetting the in-memory guard), and re-firing
 * capture on load made a second provider call with a new debug id.
 */
export const CAPTURE_ATTEMPT_KEY = "paypal-capture-attempted:";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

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
  if (args.captureError) return "failed";
  if (args.capturePending) return "processing";
  return args.phase;
}
