import { NEIL_GRAY_LANDING_PAGES, type SalePricing } from "./holiday-sale";

export interface Course {
  title: string;
  description: string;
  url: string;
  imageUrl?: string;
  promoText?: string;
  buttonText?: string;
  /** Holiday Season Sale pricing. Only rendered while the sale is active. */
  sale?: SalePricing;
}

export type Bundle = Course;

export interface InstructorPortal {
  name: string;
  slug: string;
  domains: string[];
  bio?: string;
  imageUrl?: string;
  courses: Course[];
  bundles: Bundle[];
}

export const instructorPortals: InstructorPortal[] = [
  {
    name: "Neil Gray",
    slug: "neil-gray",
    domains: ["artwithneil.com"],
    bio: "Professional character artist with years of experience in the entertainment industry.",
    imageUrl: "/instructors/neil-gray/profile.jpg",
    courses: [
      {
        title: "Drawing Drapery and Clothing with Neil Gray",
        description: "Master the art of drawing fabric, folds, and clothing on figures.",
        url: NEIL_GRAY_LANDING_PAGES.drapery,
        imageUrl: "/instructors/neil-gray/course-2.jpg",
        buttonText: "BUY NOW",
        sale: { salePrice: 85, regularPrice: 175, percentOff: 51 },
      },
      {
        title: "Character Design with Neil Gray",
        description: "Learn the fundamentals of character design from concept to final artwork.",
        url: NEIL_GRAY_LANDING_PAGES.characterDesign,
        imageUrl: "/instructors/neil-gray/course-1.jpg",
        buttonText: "BUY NOW",
        sale: { salePrice: 95, regularPrice: 195, percentOff: 51 },
      },
    ],
    bundles: [
      {
        title: "Complete Character Art Bundle",
        description: "Get both courses together and save on your character art education.",
        url: NEIL_GRAY_LANDING_PAGES.bundle,
        imageUrl: "/instructors/neil-gray/bundle.jpg",
        buttonText: "Get the Bundle",
        sale: { salePrice: 130, regularPrice: 375, percentOff: 65 },
      },
    ],
  },
];

/** Aliases that resolve to an existing portal slug. `artwithneil` is the
 * domain-style alias used for Neil Gray's course links; the canonical
 * instructor/course slug remains `neil-gray`. */
const PORTAL_SLUG_ALIASES: Record<string, string> = {
  artwithneil: "neil-gray",
};

export function getPortalBySlug(slug: string): InstructorPortal | undefined {
  const normalized = slug.trim().toLowerCase();
  const canonical = PORTAL_SLUG_ALIASES[normalized] ?? normalized;
  return instructorPortals.find((portal) => portal.slug === canonical);
}

export function getPortalByDomain(domain: string): InstructorPortal | undefined {
  const normalizedDomain = domain.split(":")[0].toLowerCase();
  return instructorPortals.find((portal) =>
    portal.domains.some((d) => d.toLowerCase() === normalizedDomain)
  );
}

export function getAllPortals(): InstructorPortal[] {
  return instructorPortals;
}
