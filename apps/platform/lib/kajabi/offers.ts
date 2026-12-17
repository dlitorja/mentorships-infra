/**
 * Canonical Kajabi checkout offers for public instructor profiles.
 *
 * Native platform checkout is disabled for instructors until further notice.
 * Every purchase button for a public instructor must send the buyer to the
 * instructor's Kajabi offer on the canonical `home.huckleberry.art` domain
 * (never `mykajabi.com` or a legacy Kajabi hostname).
 *
 * Keep this map in sync with the live Kajabi offers. Database values are used
 * only as a future fallback for instructors not listed here, and only when the
 * URL is a valid `home.huckleberry.art/offers/...` URL.
 */


/**
 * Billing cadence for each instructor's canonical 1-on-1 Kajabi offer,
 * verified against the live checkout API on 2026-12-17. All public 1-on-1
 * offers are monthly subscriptions except Jeszika Le Vye's one-time offer;
 * unknown/future canonical offers default to monthly.
 */
const KAJABI_ONE_ON_ONE_BILLING_INTERVALS: Readonly<
  Record<string, "month" | "one_time">
> = {
  "jeszika-le-vye": "one_time",
};

export function getKajabiOneOnOneBillingInterval(
  slug: string
): "month" | "one_time" {
  return KAJABI_ONE_ON_ONE_BILLING_INTERVALS[slug] ?? "month";
}

export type KajabiInstructorOffers = {
  oneOnOne?: string;
  group?: string;
};

export type KajabiDatabaseOfferUrls = {
  oneOnOne?: string | null;
  group?: string | null;
};

const KAJABI_OFFER_HOST = "home.huckleberry.art";

/**
 * True only for canonical, HTTPS Kajabi offer URLs on home.huckleberry.art.
 * Explicitly rejects mykajabi.com and any other host.
 */
export function isCanonicalKajabiOfferUrl(
  value: string | null | undefined
): value is string {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname === KAJABI_OFFER_HOST &&
      parsed.pathname.startsWith("/offers/") &&
      parsed.pathname.length > "/offers/".length
    );
  } catch {
    return false;
  }
}

/**
 * Public active instructors and their live Kajabi offers.
 * Private/inactive instructors have no public purchase surface and are
 * intentionally omitted.
 */
export const KAJABI_INSTRUCTOR_OFFERS: Readonly<
  Record<string, KajabiInstructorOffers>
> = {
  "amanda-kiefer": {
    oneOnOne: "https://home.huckleberry.art/offers/caWkx6z7/checkout",
  },
  "andrea-sipl": {
    oneOnOne: "https://home.huckleberry.art/offers/Vrvzf2Xz/checkout",
  },
  "ash-kirk": {
    oneOnOne: "https://home.huckleberry.art/offers/kNfA7gtX/checkout",
  },
  "cameron-nissen": {
    oneOnOne: "https://home.huckleberry.art/offers/xGKxSVJL/checkout",
  },
  cedarcia: {
    oneOnOne: "https://home.huckleberry.art/offers/mrebEeAF/checkout",
  },
  "daniel-new": {
    oneOnOne: "https://home.huckleberry.art/offers/LepFVokr/checkout",
  },
  "jeszika-le-vye": {
    oneOnOne: "https://home.huckleberry.art/offers/2jdobcAD/checkout",
  },
  "jordan-jardine": {
    oneOnOne: "https://home.huckleberry.art/offers/qbekGLEo/checkout",
  },
  "keven-mallqui": {
    oneOnOne: "https://home.huckleberry.art/offers/SZrKzyoT/checkout",
  },
  "kimea-zizzari": {
    oneOnOne: "https://home.huckleberry.art/offers/nTDoD9XK/checkout",
  },
  "neil-gray": {
    oneOnOne: "https://home.huckleberry.art/offers/ADNkiMXF/checkout",
  },
  "nino-vecia": {
    oneOnOne: "https://home.huckleberry.art/offers/shmUAkoC/checkout",
  },
  "oliver-titley": {
    oneOnOne: "https://home.huckleberry.art/offers/iSLmoxMk/checkout",
  },
  rakasa: {
    oneOnOne: "https://home.huckleberry.art/offers/GgkFAbpC/checkout",
  },
  "sawyer-lee": {
    oneOnOne: "https://home.huckleberry.art/offers/t48zJvLm/checkout",
  },
};

function firstValidOfferUrl(
  ...candidates: Array<string | null | undefined>
): string | undefined {
  for (const candidate of candidates) {
    if (isCanonicalKajabiOfferUrl(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Resolve the Kajabi offers for an instructor.
 *
 * Canonical URLs win over database values so stale or malformed admin URLs
 * cannot route buyers to mykajabi.com or a dead legacy URL. Database values
 * are accepted only when the instructor is not in the canonical map and the
 * value is a valid home.huckleberry.art/offers URL.
 */
export function resolveKajabiOffers(
  slug: string,
  databaseUrls?: KajabiDatabaseOfferUrls
): KajabiInstructorOffers {
  const canonical = KAJABI_INSTRUCTOR_OFFERS[slug] ?? {};
  const oneOnOne = firstValidOfferUrl(
    canonical.oneOnOne,
    databaseUrls?.oneOnOne
  );
  const group = firstValidOfferUrl(canonical.group, databaseUrls?.group);

  return {
    ...(oneOnOne ? { oneOnOne } : {}),
    ...(group ? { group } : {}),
  };
}

/**
 * Test-pack guard for profile pricing. Test/smoke products must never be
 * rendered even if one is mistakenly left active in the database.
 */
export function isTestPackProductTitle(title: string): boolean {
  const normalized = (title ?? "").trim().toLowerCase();
  const hasTestPack =
    /\btest\b/.test(normalized) && /\bpack\b/.test(normalized);
  const isSmokePack = /\bsmoke\s+pack\b/.test(normalized);
  return hasTestPack || isSmokePack;
}
