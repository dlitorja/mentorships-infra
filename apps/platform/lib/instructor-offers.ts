import type { Product } from "@/lib/queries/convex/use-products";
import { isTestPackProductTitle } from "@/lib/kajabi/offers";

export type InstructorBillingInterval = "month" | "one_time";

/**
 * Pick the public 1-on-1 product used for pricing: active, not deleted, not
 * a test/smoke pack, and highest-priced if legacy duplicates exist. Shared by
 * the profile page and public instructor cards so all surfaces show the same
 * source-of-truth price.
 */
export function selectPublicOneOnOneProduct(
  products: Product[] | undefined,
  instructorId?: string
): Product | undefined {
  return (products ?? [])
    .filter(
      (product) =>
        product.active &&
        !product.deletedAt &&
        product.mentorshipType === "one-on-one" &&
        (!instructorId || product.instructorId === instructorId) &&
        !isTestPackProductTitle(product.title)
    )
    .sort((a, b) => Number(b.price) - Number(a.price))[0];
}

export function formatInstructorPrice(
  price: string,
  interval: InstructorBillingInterval
): string {
  return interval === "one_time" ? `$${price} one-time` : `$${price} per month`;
}

export function getPurchaseButtonLabel(
  interval: InstructorBillingInterval
): string {
  return interval === "one_time"
    ? "Purchase 1-on-1 Mentorship"
    : "Purchase 1-on-1 Mentorship Subscription";
}
