import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Quote, Gift, Instagram, Youtube, Twitter, Globe } from "lucide-react";

import { Button } from "@/components/ui/button";
import { PortfolioGallery } from "@/components/instructors/portfolio-gallery";
import { InstructorNavigation } from "@/components/instructors/instructor-navigation";
import { InstructorNavigationWrapper } from "@/components/instructors/instructor-navigation-wrapper";
import { InstructorImage } from "@/components/instructors/instructor-image";
import { OffersSection } from "@/components/instructors/offers-section";
import { OfferButton } from "@/components/instructors/offer-button";
import {
  fetchPublicInstructorBySlug,
  fetchPublicInstructors,
  fetchPublicProductsByInstructorId,
  fetchPublicStudentResultsByInstructorSlug,
  fetchPublicTestimonialsByInstructorSlug,
  getInstructorNavigation,
  type PublicInstructorProfile,
  type PublicProduct,
} from "@/lib/instructors-public";
import { offersFreeMentorship } from "@/config/free-mentorship";

// The roster lives in Convex and changes without a deploy.
export const dynamic = "force-dynamic";

// Checkout runs in apps/platform. Accept the platform-specific name first,
// then the legacy marketing header variable, which some deployments point at
// the platform origin.
const PLATFORM_URL =
  process.env.NEXT_PUBLIC_PLATFORM_URL ??
  process.env.NEXT_PUBLIC_MENTORSHIPS_URL;

function getSocialIcon(platform: string): React.ReactElement {
  switch (platform.toLowerCase()) {
    case "instagram":
      return <Instagram className="h-5 w-5" />;
    case "youtube":
      return <Youtube className="h-5 w-5" />;
    case "twitter":
    case "x":
      return <Twitter className="h-5 w-5" />;
    default:
      return <Globe className="h-5 w-5" />;
  }
}

const SOCIAL_LABELS: Record<string, string> = {
  instagram: "Instagram",
  youtube: "YouTube",
  twitter: "Twitter",
  x: "X",
  artstation: "ArtStation",
  behance: "Behance",
  facebook: "Facebook",
  patreon: "Patreon",
  bluesky: "Bluesky",
  website: "Website",
};

function getSocialLabel(platform: string): string {
  return SOCIAL_LABELS[platform.toLowerCase()] ?? platform;
}

function isValidUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function normalizeSocials(
  socials: PublicInstructorProfile["socials"]
): Array<{ platform: string; url: string }> {
  const normalized: Array<{ platform: string; url: string }> = [];

  if (Array.isArray(socials)) {
    for (const social of socials) {
      if (
        social &&
        typeof social === "object" &&
        typeof social.platform === "string" &&
        typeof social.url === "string" &&
        isValidUrl(social.url)
      ) {
        normalized.push({ platform: social.platform, url: social.url });
      }
    }
    return normalized;
  }

  // Older rows (and the Convex seed data) store socials as an object keyed
  // by platform, e.g. { instagram: "https://...", website: "https://..." }.
  // Dropping that shape removed every social button from those profiles.
  if (socials && typeof socials === "object") {
    for (const [platform, url] of Object.entries(socials)) {
      if (typeof url === "string" && isValidUrl(url)) {
        normalized.push({ platform, url });
      }
    }
  }

  return normalized;
}

interface InstructorProfilePageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({
  params,
}: InstructorProfilePageProps): Promise<Metadata> {
  const { slug } = await params;
  try {
    const instructor = await fetchPublicInstructorBySlug(slug);
    if (!instructor) {
      return {
        title: "Instructor not found | Huckleberry Art Mentorships",
      };
    }
    return {
      title: `${instructor.name ?? "Instructor"} | Huckleberry Art Mentorships`,
      description: instructor.tagline,
    };
  } catch (error) {
    console.error(`Failed to load metadata for instructor "${slug}":`, error);
    return {
      title: "Instructor | Huckleberry Art Mentorships",
    };
  }
}

function renderSpotsAvailable(spots: number): React.ReactElement {
  if (spots === 0) {
    return <p className="text-sm font-bold text-red-500 mt-1">SOLD OUT</p>;
  }
  if (spots === 1) {
    return <p className="text-sm font-bold text-red-500 mt-1">ONLY 1 SPOT LEFT</p>;
  }
  if (spots === 2) {
    return <p className="text-sm font-bold text-red-500 mt-1">ONLY 2 SPOTS LEFT</p>;
  }
  return (
    <p className="text-sm text-muted-foreground mt-1">{spots} spots available</p>
  );
}

/**
 * Purchase options for instructors on native platform checkout.
 *
 * Kajabi-backed instructors render the existing `OffersSection` (which
 * already owns the inventory + waitlist flow). Native checkout happens in
 * `apps/platform`, so this block links there only when
 * `NEXT_PUBLIC_PLATFORM_URL` is configured; otherwise it shows the
 * availability status without a dead link.
 */
function NativePurchaseSection({
  instructor,
  products,
}: {
  instructor: PublicInstructorProfile;
  products: PublicProduct[];
}): React.JSX.Element | null {
  const slug = instructor.slug;
  if (!slug) return null;

  const activeProducts = products.filter(
    (product) => product.active && product.deletedAt === undefined
  );

  // Some instructors carry leftover smoke-test packs (e.g. a $2 "Test
  // 1-on-1 Pack") alongside the real product. Pick the highest-priced
  // active pack per mentorship type so the public profile never advertises
  // a test price.
  const pickProduct = (mentorshipType: string): PublicProduct | undefined =>
    activeProducts
      .filter((product) => product.mentorshipType === mentorshipType)
      .sort((a, b) => Number(b.price) - Number(a.price))[0];

  const oneOnOneProduct = pickProduct("one-on-one");
  const groupProduct = pickProduct("group");

  if (!oneOnOneProduct && !groupProduct) {
    return (
      <p className="text-sm text-muted-foreground">
        No session packs are available at this time.
      </p>
    );
  }

  const renderPurchase = ({
    kind,
    label,
    product,
    inventory,
  }: {
    kind: "one-on-one" | "group";
    label: string;
    product: PublicProduct;
    inventory: number;
  }): React.ReactElement => {
    const offerKind = kind === "one-on-one" ? "oneOnOne" : "group";
    const checkoutUrl = PLATFORM_URL
      ? `${PLATFORM_URL}/checkout?instructor=${slug}&type=${kind}`
      : "";

    return (
      <div>
        <p className="text-sm text-white/80">
          <span className="font-semibold">{label}</span> — ${product.price} for{" "}
          {product.sessionsPerPack} sessions
        </p>
        {renderSpotsAvailable(inventory)}
        <div className="mt-3">
          {inventory === 0 || checkoutUrl ? (
            // OfferButton owns the sold-out waitlist flow (Convex mutation +
            // Turnstile). The old `/waitlist` link posted to `/api/waitlist`,
            // which this app does not implement, so signup silently failed.
            <OfferButton
              kind={offerKind}
              label={
                kind === "group" ? "Buy group pack" : "Buy 1-on-1 pack"
              }
              url={checkoutUrl}
              inventory={{
                oneOnOne: instructor.oneOnOneInventory ?? 0,
                group: instructor.groupInventory ?? 0,
              }}
              instructorSlug={slug}
            />
          ) : (
            <p className="text-sm text-muted-foreground">
              Checkout is available on the platform.
            </p>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {oneOnOneProduct &&
        renderPurchase({
          kind: "one-on-one",
          label: "1-on-1 Mentorships",
          product: oneOnOneProduct,
          inventory: instructor.oneOnOneInventory ?? 0,
        })}
      {groupProduct &&
        renderPurchase({
          kind: "group",
          label: "Group Mentorships",
          product: groupProduct,
          inventory: instructor.groupInventory ?? 0,
        })}
    </div>
  );
}

export default async function InstructorProfilePage({
  params,
}: InstructorProfilePageProps): Promise<React.JSX.Element> {
  const { slug } = await params;

  const instructor = await fetchPublicInstructorBySlug(slug);
  if (!instructor) {
    notFound();
  }

  const instructorId = instructor.instructorId ?? instructor._id;
  const [roster, testimonials, studentResults, products] = await Promise.all([
    fetchPublicInstructors(),
    fetchPublicTestimonialsByInstructorSlug(slug),
    fetchPublicStudentResultsByInstructorSlug(slug),
    fetchPublicProductsByInstructorId(instructorId),
  ]);

  const navigation = getInstructorNavigation(roster, slug);
  const socialLinks = normalizeSocials(instructor.socials);

  // Kajabi URLs stay saved after an admin flips the instructor back to
  // native checkout. Gate on the mode flag, not on URL presence, or
  // marketing keeps sending buyers to a disabled Kajabi offer.
  const kajabiOffers =
    instructor.useKajabiCheckout === true
      ? [
          ...(instructor.kajabiCheckoutUrlOneOnOne && instructor.isActive !== false
            ? [
                {
                  kind: "oneOnOne" as const,
                  label: "Buy 1-on-1 mentorship",
                  url: instructor.kajabiCheckoutUrlOneOnOne,
                },
              ]
            : []),
          ...(instructor.kajabiCheckoutUrlGroup && instructor.isActive !== false
            ? [
                {
                  kind: "group" as const,
                  label: "Buy group mentorship",
                  url: instructor.kajabiCheckoutUrlGroup,
                },
              ]
            : []),
        ]
      : [];

  return (
    <InstructorNavigation>
      <div className="min-h-screen bg-background">
        <div className="container mx-auto px-4 py-8 md:py-16">
          <InstructorNavigationWrapper
            currentSlug={slug}
            next={navigation.next}
            previous={navigation.previous}
          />

          <div className="mx-auto max-w-6xl">
            <div className="grid gap-8 md:grid-cols-2 lg:gap-12">
              <div className="relative aspect-square w-full overflow-hidden rounded-lg">
                <InstructorImage
                  src={instructor.profileImageUrl}
                  alt={instructor.name ?? "Instructor"}
                  sizes="(max-width: 768px) 100vw, 50vw"
                  priority
                />
              </div>

              <div className="flex flex-col space-y-8">
                <div>
                  <h1 className="text-3xl md:text-4xl lg:text-5xl font-bold uppercase tracking-wider text-white">
                    {instructor.name}
                  </h1>
                  {instructor.tagline && (
                    <p className="mt-2 text-sm uppercase tracking-wide text-primary">
                      {instructor.tagline}
                    </p>
                  )}
                </div>

                {instructor.bio && (
                  <div>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                      About
                    </h2>
                    <p className="text-white/80 leading-relaxed whitespace-pre-line">
                      {instructor.bio}
                    </p>
                  </div>
                )}

                {instructor.specialties && instructor.specialties.length > 0 && (
                  <div>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                      Specialties
                    </h2>
                    <div className="flex flex-wrap gap-2">
                      {instructor.specialties.map((specialty) => (
                        <span
                          key={specialty}
                          className="text-sm text-white/70 bg-white/5 px-3 py-1 rounded"
                        >
                          {specialty}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {instructor.background && instructor.background.length > 0 && (
                  <div>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                      Background
                    </h2>
                    <div className="flex flex-wrap gap-2">
                      {instructor.background.map((bg) => (
                        <span
                          key={bg}
                          className="text-sm text-white/70 border border-white/20 px-3 py-1 rounded"
                        >
                          {bg}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {socialLinks.length > 0 && (
                  <div>
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-4">
                      Socials
                    </h2>
                    <div className="flex flex-wrap gap-3">
                      {socialLinks.map((social) => (
                        <Button
                          key={social.url}
                          asChild
                          size="sm"
                          className="flex items-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold"
                        >
                          <a
                            href={social.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`${getSocialLabel(social.platform)} (opens in a new window)`}
                          >
                            {getSocialIcon(social.platform)}
                            {getSocialLabel(social.platform)}
                          </a>
                        </Button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                    Purchase
                  </h2>
                  {instructor.isActive === false ? (
                    <p className="text-sm text-white/70">
                      Purchasing will be available soon.
                    </p>
                  ) : kajabiOffers.length > 0 ? (
                    <OffersSection offers={kajabiOffers} instructorSlug={slug} />
                  ) : (
                    <NativePurchaseSection
                      instructor={instructor}
                      products={products}
                    />
                  )}
                </div>

                {offersFreeMentorship(slug) && (
                  <div className="pt-8 border-t border-border">
                    <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">
                      Free Mentorship
                    </h2>
                    <p className="text-white/70 mb-4 text-sm">
                      Sign up for a free mentorship session. Sessions may be recorded and
                      uploaded to YouTube.
                    </p>
                    <Button
                      asChild
                      size="sm"
                      className="flex items-center gap-2 bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold"
                    >
                      <Link href={`/free-mentorship?instructor=${slug}`}>
                        <Gift className="h-4 w-4" />
                        Sign Up for Free Session
                      </Link>
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {instructor.portfolioImages && instructor.portfolioImages.length > 0 && (
              <div className="mt-16">
                <h2 className="text-2xl font-bold uppercase tracking-wider text-white mb-6">
                  Portfolio
                </h2>
                <PortfolioGallery
                  images={instructor.portfolioImages}
                  instructorName={instructor.name ?? "Instructor"}
                />
              </div>
            )}

            {studentResults.length > 0 && (
              <div className="mt-16">
                <h2 className="text-2xl font-bold uppercase tracking-wider text-white mb-6">
                  Student Success Stories
                </h2>
                <PortfolioGallery
                  images={studentResults.map((result) => result.imageUrl)}
                  instructorName={instructor.name ?? "Instructor"}
                />
              </div>
            )}

            {testimonials.length > 0 && (
              <div className="mt-16">
                <h2 className="text-2xl font-bold uppercase tracking-wider text-white mb-8">
                  Testimonials
                </h2>
                <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
                  {testimonials.map((testimonial) => (
                    <div
                      key={testimonial._id}
                      className="rounded-lg bg-card p-6 border border-border"
                    >
                      <Quote className="h-5 w-5 text-primary mb-4" />
                      <div className="text-sm text-white/80 leading-relaxed mb-4">
                        {testimonial.text.split("\n\n").map((paragraph, pIndex, paragraphs) => (
                          <p key={pIndex} className={pIndex > 0 ? "mt-3" : ""}>
                            {pIndex === 0 && '"'}
                            {paragraph}
                            {pIndex === paragraphs.length - 1 && '"'}
                          </p>
                        ))}
                      </div>
                      <div className="border-t border-border pt-4">
                        <p className="font-semibold uppercase tracking-wide text-white text-xs">
                          {testimonial.name}
                        </p>
                        {testimonial.role && (
                          <p className="text-xs text-muted-foreground mt-1">
                            {testimonial.role}
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </InstructorNavigation>
  );
}
