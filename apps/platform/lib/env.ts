/**
 * Deployment-environment helpers shared by the webhook routes, middleware, and
 * the UX bypass sites.
 *
 * The test bypass is deliberately gated on the deployment, not just on a flag:
 * a leaked shared key on production would let a caller forge paid orders or
 * refunds. Keeping the predicate in one place means the Stripe route, PayPal
 * route, Daily route, and the four onboarding-bypass sites cannot drift.
 */

export function isNonProductionDeployment(): boolean {
  // On Vercel, `NODE_ENV` is "production" even on previews, so the `&&` is
  // intentional: a Vercel preview is still blocked. The bypass runs locally
  // (NODE_ENV=development) or on a non-Vercel host where both are unset.
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.VERCEL_ENV !== "production"
  );
}

/** True when the test-webhook bypass flag is set on a non-production host. */
export function isTestWebhookBypassEnabled(): boolean {
  return (
    isNonProductionDeployment() &&
    process.env.TEST_WEBHOOK_BYPASS === "true"
  );
}

/** Length-aware constant-time-ish comparison for the bypass shared key. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * True only when the bypass is enabled on a non-production deployment AND the
 * caller presented the configured shared key.
 */
export function hasValidTestWebhookBypassKey(
  provided: string | null | undefined
): boolean {
  if (!isTestWebhookBypassEnabled()) return false;
  const expected = process.env.TEST_WEBHOOK_BYPASS_KEY;
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof provided !== "string" || provided.length === 0) return false;
  return safeEqual(provided, expected);
}
