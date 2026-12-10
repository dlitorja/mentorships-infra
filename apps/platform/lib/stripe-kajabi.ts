import Stripe from "stripe";

let _kajabiStripe: Stripe | null = null;

/**
 * Read client for the Kajabi connected Stripe account. The key is a
 * restricted live key; it is only used to retrieve invoices and related
 * payment objects from that account.
 */
export function getKajabiStripe(): Stripe {
  if (_kajabiStripe) return _kajabiStripe;
  const key = process.env.STRIPE_SECRET_KEY_PLATFORM;
  if (!key) {
    throw new Error("STRIPE_SECRET_KEY_PLATFORM is not set");
  }
  _kajabiStripe = new Stripe(key, {
    apiVersion: "2025-02-24.acacia",
  });
  return _kajabiStripe;
}
