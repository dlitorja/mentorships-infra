import { createHash } from "node:crypto";

export type CheckoutBuyerKind = "user" | "guest";

/**
 * Builds the server-side hashed buyer key passed to Convex `/orders/create` for
 * the staging rate-limiter pilot. Only the prefixed SHA-256 digest crosses the
 * network / is persisted in the component; raw emails and Clerk ids never do.
 */
export function buildCheckoutRateLimitKey(
  kind: CheckoutBuyerKind,
  value: string,
): string {
  const normalized = kind === "guest" ? value.trim().toLowerCase() : value.trim();
  if (!normalized) {
    throw new Error("A checkout buyer identifier is required for rate limiting");
  }
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  return `checkout:${kind}:${digest}`;
}
