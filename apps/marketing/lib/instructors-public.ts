import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getConvexClient } from "./convex";

/**
 * Server-side reads for the public instructor roster.
 *
 * Source of truth is the same Convex `instructors` table that
 * `apps/platform` renders. The marketing pages used to read
 * `apps/marketing/lib/instructors.ts` (a hand-maintained array frozen in
 * time); that file now only backs legacy checkout links / admin flags.
 *
 * Narrow types are declared here because `getPublicInstructors` and
 * `getInstructorBySlug` intentionally return allow-listed shapes — never
 * the full Convex document — so a type derived from the query is already
 * the public contract.
 */

export type PublicInstructorListItem = {
  _id: Id<"instructors">;
  _creationTime: number;
  name?: string;
  slug?: string;
  tagline?: string;
  bio?: string;
  profileImageUrl?: string;
  specialties?: string[];
  isActive?: boolean;
  isNew?: boolean;
  isListed?: boolean;
  /** False when the instructor is listed but paused/not accepting students. */
  available?: boolean;
  oneOnOneInventory?: number;
  groupInventory?: number;
  maxActiveStudents?: number;
  activeStudentCount?: number;
  createdAt?: number;
  deletedAt?: number;
  isCompletelySoldOut?: boolean;
  useKajabiCheckout?: boolean;
};

export type PublicInstructorProfile = PublicInstructorListItem & {
  background?: string[];
  socials?: Array<{ platform?: string; url?: string }> | unknown;
  portfolioImages?: string[];
  instructorId?: string;
  useKajabiCheckout?: boolean;
  kajabiCheckoutUrlOneOnOne?: string;
  kajabiCheckoutUrlGroup?: string;
};

export type PublicInstructorTestimonial = {
  _id: string;
  name: string;
  text: string;
  role?: string;
};

export type PublicStudentResult = {
  _id: string;
  imageUrl: string;
  studentName: string | null;
};

export type PublicProduct = {
  _id: string;
  instructorId?: string;
  title: string;
  description?: string;
  price: string;
  currency?: string;
  sessionsPerPack: number;
  mentorshipType: string;
  active: boolean;
  deletedAt?: number;
};

/**
 * Whether a row belongs on the public roster.
 *
 * Only `isListed === false` hides a row. An inactive-but-listed
 * instructor stays visible as "currently unavailable" (D-6), matching
 * `apps/platform`'s grid.
 */
export function isPubliclyVisible(
  instructor: Pick<PublicInstructorListItem, "isListed">
): boolean {
  return instructor.isListed !== false;
}

/**
 * Visible instructors for the roster / homepage carousel.
 *
 * `getPublicInstructors` already filters server-side, but the deployed
 * query has historically lagged the source, so filter again here to
 * guarantee marketing matches the platform grid.
 */
export async function fetchPublicInstructors(): Promise<
  PublicInstructorListItem[]
> {
  const client = getConvexClient();
  const rows = (await client.query(
    api.instructors.getPublicInstructors,
    {}
  )) as PublicInstructorListItem[];
  return rows.filter(isPubliclyVisible);
}

/**
 * Full public profile for `/instructors/[slug]`, or `null` when the slug
 * is missing, unlisted, or soft-deleted. Inactive-but-listed instructors
 * remain viewable (matching `apps/platform`), but the roster hides them.
 */
export async function fetchPublicInstructorBySlug(
  slug: string
): Promise<PublicInstructorProfile | null> {
  const client = getConvexClient();
  const row = (await client.query(api.instructors.getInstructorBySlug, {
    slug,
  })) as PublicInstructorProfile | null;
  if (!row) return null;
  if (row.deletedAt !== undefined || row.isListed === false) return null;
  return row;
}

export async function fetchPublicTestimonialsByInstructorSlug(
  slug: string
): Promise<PublicInstructorTestimonial[]> {
  try {
    const client = getConvexClient();
    return (await client.query(
      api.instructors.getPublicTestimonialsByInstructorSlug,
      { slug }
    )) as PublicInstructorTestimonial[];
  } catch (error) {
    // Preview deployments can briefly point at a Convex deployment that
    // predates this query (Convex and Vercel deploy independently). Keep
    // the profile page rendering rather than 500ing during that window.
    console.error(
      `Failed to load public testimonials for instructor "${slug}":`,
      error
    );
    return [];
  }
}

export async function fetchPublicStudentResultsByInstructorSlug(
  slug: string
): Promise<PublicStudentResult[]> {
  try {
    const client = getConvexClient();
    return (await client.query(
      api.instructors.getPublicStudentResultsByInstructorSlug,
      { slug }
    )) as PublicStudentResult[];
  } catch (error) {
    console.error(
      `Failed to load public student results for instructor "${slug}":`,
      error
    );
    return [];
  }
}

/**
 * Active/legacy mentorship products for an instructor. Used by the public
 * profile page to decide which purchase options exist when the instructor
 * is on native platform checkout rather than Kajabi.
 */
export async function fetchPublicProductsByInstructorId(
  instructorId: string
): Promise<PublicProduct[]> {
  try {
    const client = getConvexClient();
    return (await client.query(api.products.getProductsByInstructorId, {
      instructorId: instructorId as Id<"instructors">,
    })) as PublicProduct[];
  } catch (error) {
    console.error(
      `Failed to load public products for instructor "${instructorId}":`,
      error
    );
    return [];
  }
}

/**
 * Circular alphabetical navigation for the profile page. Computed
 * server-side from the same visible roster the grid renders.
 */
export function getInstructorNavigation(
  instructors: Array<Pick<PublicInstructorListItem, "slug" | "name">>,
  currentSlug: string
): {
  next: { slug: string; name?: string } | null;
  previous: { slug: string; name?: string } | null;
  currentIndex: number;
  totalCount: number;
} {
  const order = instructors
    .filter(
      (instructor): instructor is { slug: string; name?: string } =>
        typeof instructor.slug === "string" && instructor.slug.length > 0
    )
    .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));

  const currentIndex = order.findIndex((row) => row.slug === currentSlug);
  if (currentIndex === -1) {
    return {
      next: null,
      previous: null,
      currentIndex: -1,
      totalCount: order.length,
    };
  }

  return {
    next: order[(currentIndex + 1) % order.length] ?? null,
    previous: order[(currentIndex === 0 ? order.length : currentIndex) - 1] ?? null,
    currentIndex: currentIndex + 1,
    totalCount: order.length,
  };
}
