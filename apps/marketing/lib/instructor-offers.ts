import type { PublicProduct } from "./instructors-public";

export const KAJABI_ONE_ON_ONE_CHECKOUT_URLS: Readonly<Record<string, string>> = {
  "amanda-kiefer": "https://home.huckleberry.art/offers/caWkx6z7/checkout",
  "andrea-sipl": "https://home.huckleberry.art/offers/Vrvzf2Xz/checkout",
  "ash-kirk": "https://home.huckleberry.art/offers/kNfA7gtX/checkout",
  "cameron-nissen": "https://home.huckleberry.art/offers/xGKxSVJL/checkout",
  "cedarcia": "https://home.huckleberry.art/offers/mrebEeAF/checkout",
  "daniel-new": "https://home.huckleberry.art/offers/LepFVokr/checkout",
  "jeszika-le-vye": "https://home.huckleberry.art/offers/hVpGToUo/checkout",
  "jordan-jardine": "https://home.huckleberry.art/offers/qbekGLEo/checkout",
  "keven-mallqui": "https://home.huckleberry.art/offers/SZrKzyoT/checkout",
  "kimea-zizzari": "https://home.huckleberry.art/offers/nTDoD9XK/checkout",
  "neil-gray": "https://home.huckleberry.art/offers/ADNkiMXF/checkout",
  "nino-vecia": "https://home.huckleberry.art/offers/shmUAkoC/checkout",
  "oliver-titley": "https://home.huckleberry.art/offers/iSLmoxMk/checkout",
  "rakasa": "https://home.huckleberry.art/offers/GgkFAbpC/checkout",
  "sawyer-lee": "https://home.huckleberry.art/offers/t48zJvLm/checkout",
};

export type InstructorBillingInterval = "month" | "one_time";

/**
 * Public 1-on-1 Kajabi billing cadence, verified against live checkout on
 * 2026-12-17. All public 1-on-1 offers are monthly subscriptions.
 */
const KAJABI_ONE_ON_ONE_BILLING_INTERVALS: Readonly<
  Record<string, InstructorBillingInterval>
> = {};

export function getKajabiOneOnOneBillingInterval(
  slug: string
): InstructorBillingInterval {
  return KAJABI_ONE_ON_ONE_BILLING_INTERVALS[slug] ?? "month";
}

export function selectPublicOneOnOneProduct(
  products: PublicProduct[] | undefined,
  instructorId?: string
): PublicProduct | undefined {
  const isTestPack = (title: string): boolean => {
    const n = (title ?? "").trim().toLowerCase();
    return (/\btest\b/.test(n) && /\bpack\b/.test(n)) || /\bsmoke\s+pack\b/.test(n);
  };
  return (products ?? [])
    .filter(
      (p) =>
        p.active &&
        p.deletedAt === undefined &&
        p.mentorshipType === "one-on-one" &&
        (!instructorId || String(p.instructorId) === String(instructorId)) &&
        !isTestPack(p.title)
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
