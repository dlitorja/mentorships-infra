/**
 * Whether a product is listed for checkout.
 *
 * `active` is an explicit admin toggle. When it is omitted (older callers), the
 * previous behaviour is kept: a product is active while at least one payment
 * provider is enabled. Turning providers off must not be the only way to hide a
 * pack from checkout.
 */
export function resolveProductActive(
  active: boolean | undefined,
  enableStripe: boolean,
  enablePayPal: boolean
): boolean {
  return active ?? (enableStripe || enablePayPal);
}
