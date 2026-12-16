"use client";

import { use, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink, Twitter, Instagram, Youtube, Quote } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PortfolioGallery } from "@/components/instructors/portfolio-gallery";
import { useInstructorBySlug, useInstructorTestimonials, useInstructorStudentResults } from "@/lib/queries/convex/use-instructors";
import { useProductsByInstructor } from "@/lib/queries/convex/use-products";
import { InstructorNavigation } from "@/components/instructors/instructor-navigation";
import { InstructorNavigationWrapper } from "@/components/instructors/instructor-navigation-wrapper";
import { getPortalBySlug } from "@/config/instructor-portals";
import { type PublicInstructor } from "@/lib/queries/convex/use-instructors";

interface InstructorProfilePageProps {
  params: Promise<{ slug: string }>;
}

type SocialPlatform = {
  platform: string;
  url: string;
};

type Testimonial = {
  _id: string;
  name: string;
  text: string;
};

type StudentResult = {
  _id: string;
  imageUrl?: string;
};

/**
 * Renders the icon for a social platform link.
 */
function SocialIcon({ platform }: { platform: string }) {
  switch (platform) {
    case "twitter":
      return <Twitter className="h-4 w-4" />;
    case "instagram":
      return <Instagram className="h-4 w-4" />;
    case "youtube":
      return <Youtube className="h-4 w-4" />;
    case "artstation":
    case "patreon":
    case "bluesky":
    case "website":
    default:
      return <ExternalLink className="h-4 w-4" />;
  }
}

/**
 * Renders a styled external link for a social platform.
 */
function SocialLink({ url, platform }: { url: string; platform: string }) {
  const platformNames: Record<string, string> = {
    twitter: "Twitter",
    instagram: "Instagram",
    artstation: "ArtStation",
    website: "Website",
    youtube: "YouTube",
    patreon: "Patreon",
    bluesky: "Bluesky",
    facebook: "Facebook",
    behance: "Behance",
  };

  return (
    <Button
      asChild
      variant="default"
      size="lg"
      className="gap-2 shadow-md hover:shadow-lg transition-shadow"
    >
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="flex items-center"
      >
        <SocialIcon platform={platform} />
        {platformNames[platform] || platform}
      </a>
    </Button>
  );
}

/**
 * Renders the purchase section for an instructor, including session packs and waitlist links.
 */
function InstructorExtras({
  instructorId,
  instructorSlug,
  oneOnOneInventory,
  groupInventory,
  useKajabiCheckout,
  kajabiCheckoutUrlOneOnOne,
  kajabiCheckoutUrlGroup,
}: {
  instructorId: string;
  instructorSlug: string;
  oneOnOneInventory: number;
  groupInventory: number;
  useKajabiCheckout?: boolean;
  kajabiCheckoutUrlOneOnOne?: string;
  kajabiCheckoutUrlGroup?: string;
}) {
  // These hooks require a valid instructors table id; they will only mount when we have one
  const {
    data: productsData,
    isLoading: isLoadingProducts,
    isFetched: isFetchedProducts,
  } = useProductsByInstructor(instructorId);

  const activeProducts = (productsData ?? []).filter((p) => p.active);
  const oneOnOneProduct = activeProducts.find((p) => p.mentorshipType === "one-on-one");
  const groupProduct = activeProducts.find((p) => p.mentorshipType === "group");

  const renderSpotsAvailable = (spots: number) => {
    if (spots === 0) {
      return (
        <p className="text-sm font-bold text-red-600 mt-1">
          SOLD OUT
        </p>
      );
    } else if (spots === 1) {
      return (
        <p className="text-sm font-bold text-red-600 mt-1">
          ONLY 1 SPOT LEFT
        </p>
      );
    } else if (spots === 2) {
      return (
        <p className="text-sm font-bold text-red-600 mt-1">
          ONLY 2 SPOTS LEFT
        </p>
      );
    } else {
      return (
        <p className="text-sm text-muted-foreground mt-1">
          {spots} spots available
        </p>
      );
    }
  };

  // Kajabi external checkout mode
  if (useKajabiCheckout) {
    return (
      <div>
        <h2 className="text-2xl font-semibold mb-3">Purchase</h2>
        <div className="space-y-4">
          {kajabiCheckoutUrlOneOnOne && (
            <div>
              <p className="text-lg">
                <span className="font-semibold">1-on-1 Mentorships</span>
              </p>
              {renderSpotsAvailable(oneOnOneInventory)}
              <div className="mt-4">
                {oneOnOneInventory === 0 ? (
                  <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                    <Link href={`/waitlist?instructor=${instructorSlug}&type=one-on-one`}>Sign up for waitlist</Link>
                  </Button>
                ) : (
                  <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                    <Link href={kajabiCheckoutUrlOneOnOne} target="_blank" rel="noopener noreferrer">
                      Buy 1-on-1 pack
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          )}

          {kajabiCheckoutUrlGroup && (
            <div className="mt-4 pt-4 border-t">
              <p className="text-lg">
                <span className="font-semibold">Group Mentorships</span>
              </p>
              {renderSpotsAvailable(groupInventory)}
              <div className="mt-4">
                {groupInventory === 0 ? (
                  <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                    <Link href={`/waitlist?instructor=${instructorSlug}&type=group`}>Sign up for waitlist</Link>
                  </Button>
                ) : (
                  <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                    <Link href={kajabiCheckoutUrlGroup} target="_blank" rel="noopener noreferrer">
                      Buy group pack
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Standard internal checkout mode
  return (
    <div>
      <h2 className="text-2xl font-semibold mb-3">Purchase</h2>
      <div className="space-y-4">
        {oneOnOneProduct ? (
          <div>
            <p className="text-lg">
              <span className="font-semibold">1-on-1 Mentorships:</span>{" "}
              ${oneOnOneProduct.price} for {oneOnOneProduct.sessionsPerPack} sessions
            </p>
            {renderSpotsAvailable(oneOnOneInventory)}
            <div className="mt-4">
              {oneOnOneInventory === 0 ? (
                <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                  <Link href={`/waitlist?instructor=${instructorSlug}&type=one-on-one`}>Sign up for waitlist</Link>
                </Button>
              ) : (
                <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                  <Link href={`/checkout?instructor=${instructorSlug}&type=one-on-one`}>Buy 1-on-1 pack</Link>
                </Button>
              )}
            </div>
          </div>
        ) : null}

        {groupProduct ? (
          <div className="mt-4 pt-4 border-t">
            <p className="text-lg">
              <span className="font-semibold">Group Mentorships:</span>{" "}
              ${groupProduct.price} for {groupProduct.sessionsPerPack} sessions
            </p>
            {renderSpotsAvailable(groupInventory)}
            <div className="mt-4">
              {groupInventory === 0 ? (
                <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                  <Link href={`/waitlist?instructor=${instructorSlug}&type=group`}>Sign up for waitlist</Link>
                </Button>
              ) : (
                <Button asChild size="lg" className="vibrant-gradient-button transition-all">
                  <Link href={`/checkout?instructor=${instructorSlug}&type=group`}>Buy group pack</Link>
                </Button>
              )}
            </div>
          </div>
        ) : null}

        {isFetchedProducts && !isLoadingProducts && !oneOnOneProduct && !groupProduct ? (
          <p className="text-muted-foreground">No session packs available at this time.</p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Loads and renders the public instructor profile page.
 */
function InstructorProfileContent({ slug }: { slug: string }) {
  const { data: instructor, isLoading } = useInstructorBySlug(slug);
  const publicInstructor = instructor as PublicInstructor | undefined;
  // Use the instructors table id returned as instructorId from getInstructorBySlug
  const instructorIdForQueries: string | undefined =
    publicInstructor && typeof publicInstructor.instructorId === "string"
      ? publicInstructor.instructorId
      : undefined;
  const [profileImageError, setProfileImageError] = useState(false);

  useEffect(() => {
    setProfileImageError(false);
  }, [publicInstructor?.profileImageUrl]);

  const oneOnOneInventory = publicInstructor?.oneOnOneInventory ?? 0;
  const groupInventory = publicInstructor?.groupInventory ?? 0;

  const socialLinks = (publicInstructor?.socials as SocialPlatform[] | undefined) || [];

  if (isLoading) {
    return (
      <div className="min-h-screen bg-background">
        <div className="container mx-auto px-4 py-8 md:py-12">
          <div className="mx-auto max-w-6xl">
            <div className="text-center py-20">
              <p className="text-muted-foreground">Loading...</p>
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (!publicInstructor) {
    // Not found (Convex returned null after loading)
    notFound();
  }

  // Treat undefined isActive as active for backward compatibility
  // Only 404 if soft-deleted; allow viewing inactive profiles (no purchasing)
  if (publicInstructor.deletedAt) {
    notFound();
  }

  return (
    <InstructorNavigation>
      <div className="min-h-screen bg-background">
        <div className="container mx-auto px-4 py-8 md:py-12">
          <div className="mx-auto max-w-6xl">
            <InstructorNavigationWrapper currentSlug={publicInstructor.slug!} />

            <div className="grid gap-8 md:grid-cols-2 lg:gap-12">
              <div className="relative aspect-square w-full overflow-hidden rounded-lg">
                <Image
                  src={profileImageError ? "/placeholder-instructor.svg" : (publicInstructor.profileImageUrl || "/placeholder-instructor.svg")}
                  alt={publicInstructor.name || "Instructor"}
                  fill
                  className="object-cover"
                  sizes="(max-width: 768px) 100vw, 50vw"
                  priority
                  onError={() => setProfileImageError(true)}
                />
              </div>

              <div className="flex flex-col space-y-6">
                <div>
                  <h1 className="text-4xl font-bold tracking-tight md:text-5xl">{publicInstructor.name}</h1>
                  <p className="mt-2 text-xl text-muted-foreground">{publicInstructor.tagline}</p>
                  {getPortalBySlug(publicInstructor.slug ?? "") ? (
                    <div className="mt-4">
                      <Button asChild variant="outline" size="lg">
                        <Link href={`/instructors/${publicInstructor.slug}/courses`}>
                          View Courses
                        </Link>
                      </Button>
                    </div>
                  ) : null}
                </div>

                {publicInstructor.bio && (
                  <div>
                    <h2 className="text-2xl font-semibold mb-3">About</h2>
                    <p className="text-muted-foreground leading-relaxed">{publicInstructor.bio}</p>
                  </div>
                )}

                {publicInstructor.specialties && publicInstructor.specialties.length > 0 && (
                  <div>
                    <h2 className="text-2xl font-semibold mb-3">Specialties</h2>
                    <div className="flex flex-wrap gap-2">
                      {publicInstructor.specialties.map((specialty) => (
                        <Badge key={specialty} variant="secondary" className="text-sm">
                          {specialty}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}

                {publicInstructor.background && publicInstructor.background.length > 0 && (
                  <div>
                    <h2 className="text-2xl font-semibold mb-3">Background</h2>
                    <div className="flex flex-wrap gap-2">
                      {publicInstructor.background.map((bg) => (
                        <Badge key={bg} variant="outline" className="text-sm">
                          {bg}
                        </Badge>
                      ))}
                    </div>
                  </div>
                )}

                {instructorIdForQueries && publicInstructor.isActive !== false ? (
                  <InstructorExtras
                    instructorId={instructorIdForQueries}
                    instructorSlug={publicInstructor.slug!}
                    oneOnOneInventory={oneOnOneInventory}
                    groupInventory={groupInventory}
                    useKajabiCheckout={publicInstructor.useKajabiCheckout}
                    kajabiCheckoutUrlOneOnOne={publicInstructor.kajabiCheckoutUrlOneOnOne}
                    kajabiCheckoutUrlGroup={publicInstructor.kajabiCheckoutUrlGroup}
                  />
                ) : instructorIdForQueries ? (
                  <p className="text-muted-foreground">
                    {publicInstructor.name ?? "This instructor"} isn&apos;t
                    currently accepting new students. If you already have a
                    pack with them, you can still book from your dashboard.
                  </p>
                ) : null}

                {socialLinks.length > 0 && (
                  <div>
                    <h2 className="text-2xl font-semibold mb-3">Socials</h2>
                    <div className="flex flex-wrap gap-2">
                      {socialLinks.map((social) => (
                        <SocialLink key={social.url} url={social.url} platform={social.platform} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {publicInstructor.portfolioImages && publicInstructor.portfolioImages.length > 0 && (
              <div className="mt-12">
                <div className="mb-6 flex items-center gap-3">
                  <h2 className="text-3xl font-bold">Portfolio</h2>
                  <p className="text-sm text-muted-foreground">Click any image to view in full size</p>
                </div>
                <PortfolioGallery images={publicInstructor.portfolioImages} instructorName={publicInstructor.name!} />
              </div>
            )}

            {/* Full-width sections below keep desktop layout intact */}
            {instructorIdForQueries ? (
              <InstructorFullWidthSections
                instructorId={instructorIdForQueries}
                instructorName={publicInstructor.name!}
              />
            ) : null}
          </div>
        </div>
      </div>
    </InstructorNavigation>
  );
}

/**
 * Renders full-width testimonials and student results below the instructor profile split.
 */
function InstructorFullWidthSections({
  instructorId,
  instructorName,
}: {
  instructorId: string;
  instructorName: string;
}) {
  const { data: testimonialsData } = useInstructorTestimonials(instructorId);
  const { data: studentResultsData } = useInstructorStudentResults(instructorId);

  const testimonials = testimonialsData as Testimonial[] | undefined;
  const studentResults = studentResultsData as StudentResult[] | undefined;

  return (
    <>
      {testimonials && testimonials.length > 0 && (
        <div className="mt-12">
          <h2 className="text-3xl font-bold mb-6">Testimonials</h2>
          <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
            {testimonials.map((testimonial) => (
              <div key={testimonial._id} className="rounded-lg border bg-card p-6 shadow-sm">
                <Quote className="h-6 w-6 text-muted-foreground mb-4" />
                <div className="text-base leading-relaxed mb-4 italic">{testimonial.text}</div>
                <div>
                  <p className="font-semibold">{testimonial.name}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {studentResults && studentResults.length > 0 && (
        <div className="mt-12">
          <h2 className="text-3xl font-bold mb-6">Student Success Stories</h2>
          <PortfolioGallery
            images={studentResults
              .map((r) => r.imageUrl)
              .filter((url): url is string => Boolean(url))}
            instructorName={instructorName}
          />
        </div>
      )}
    </>
  );
}

/**
 * Page component that unwraps the async params and renders the instructor profile.
 */
export default function InstructorProfilePage({
  params,
}: InstructorProfilePageProps) {
  const { slug } = use(params);
  return <InstructorProfileContent slug={slug} />;
}
