export type CheckoutParamSource = { get(name: string): string | null } | null;

export type ResolvedCheckoutParams = {
  /** Our Convex order id (drives the status poll). */
  orderId: string | null;
  /** PayPal's order id (drives the capture call). */
  paypalOrderId: string | null;
  stripeSessionId: string | null;
  isPayPalReturn: boolean;
  isNew: boolean;
  isGuest: boolean;
  magicLinkFailed: boolean;
};

/**
 * PayPal appends `token` (the PayPal order id) and `PayerID` to the return URL;
 * older links used `order_id`. Stripe returns `session_id`. The success page
 * needs the two ids kept apart: `token` goes to the capture route, our
 * `checkout_order_id` goes to the status poll.
 */
export function resolveCheckoutParams(
  params: CheckoutParamSource
): ResolvedCheckoutParams {
  const checkoutOrderId = params?.get("checkout_order_id") ?? null;
  const rawOrderId = params?.get("order_id") ?? null;
  const token = params?.get("token") ?? null;
  const stripeSessionId = params?.get("session_id") ?? null;
  const paypalOrderId = token ?? rawOrderId;

  return {
    orderId: checkoutOrderId ?? rawOrderId,
    paypalOrderId,
    stripeSessionId,
    isPayPalReturn: Boolean(paypalOrderId) && !stripeSessionId,
    isNew: params?.get("new") === "1",
    isGuest: params?.get("guest") === "1",
    magicLinkFailed: params?.get("magic_link_failed") === "1",
  };
}
