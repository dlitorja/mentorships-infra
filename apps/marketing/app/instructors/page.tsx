import Link from "next/link";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InstructorImage } from "@/components/instructors/instructor-image";
import {
  fetchPublicInstructors,
  type PublicInstructorListItem,
} from "@/lib/instructors-public";

// Force dynamic rendering to read the live Convex roster on each request.
export const dynamic = "force-dynamic";

// Fisher-Yates shuffle algorithm to randomize array
function shuffleArray<T>(array: T[]): T[] {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export default async function InstructorsPage(): Promise<React.JSX.Element> {
  let visibleInstructors: PublicInstructorListItem[] = [];
  let loadFailed = false;

  try {
    visibleInstructors = await fetchPublicInstructors();
  } catch (error) {
    loadFailed = true;
    console.error("Failed to load the public instructor roster:", error);
  }

  // Randomize order on each request, matching the previous marketing page.
  // Keep paused instructors visible but after the available roster (same
  // ordering rule as apps/platform).
  const randomizedInstructors = shuffleArray(visibleInstructors).sort(
    (a, b) => Number(a.available === false) - Number(b.available === false)
  );

  // Deterministically select first 6 visible instructors alphabetically for
  // priority loading, regardless of the shuffled display order.
  const priorityInstructorIds = new Set(
    visibleInstructors
      .slice()
      .sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""))
      .slice(0, 6)
      .map((inst) => inst._id)
  );

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-16">
        <div className="mx-auto max-w-7xl">
          <h1 className="section-title mb-16 text-white">Our Instructors</h1>

          {randomizedInstructors.length === 0 ? (
            <p className="text-center text-muted-foreground">
              {loadFailed
                ? "Unable to load instructors right now. Please try again shortly."
                : "No instructors are listed at this time."}
            </p>
          ) : (
            <div className="grid gap-8 md:grid-cols-2 lg:grid-cols-3">
              {randomizedInstructors.map((instructor) => {
                if (!instructor.slug) return null;
                return (
                  <div key={instructor._id} className="group">
                    <Link
                      href={`/instructors/${instructor.slug}`}
                      className="relative aspect-[4/3] w-full overflow-hidden cursor-pointer block rounded-lg"
                    >
                      <InstructorImage
                        src={instructor.profileImageUrl}
                        alt={`${instructor.name ?? "Instructor"} profile picture`}
                        priority={priorityInstructorIds.has(instructor._id)}
                      />
                      {instructor.isNew && (
                        <Badge
                          className="absolute top-4 left-4 bg-primary text-primary-foreground px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                          aria-label="New instructor"
                        >
                          NEW
                        </Badge>
                      )}
                      {instructor.available === false ? (
                        <Badge
                          className="absolute top-4 right-4 bg-amber-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                          aria-label="Currently unavailable"
                        >
                          UNAVAILABLE
                        </Badge>
                      ) : Boolean(instructor.isCompletelySoldOut) ||
                        (instructor.oneOnOneInventory ?? 0) === 0 ? (
                        <Badge
                          className="absolute top-4 right-4 bg-red-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                          aria-label="Sold out"
                        >
                          SOLD OUT
                        </Badge>
                      ) : null}
                    </Link>

                    <div className="mt-4">
                      <h3 className="text-xl font-bold uppercase tracking-wider text-white">
                        {instructor.name ?? "Instructor"}
                      </h3>
                      <p className="mt-1 text-xs uppercase tracking-wide text-muted-foreground">
                        {instructor.tagline}
                      </p>

                      {instructor.specialties && instructor.specialties.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {instructor.specialties.slice(0, 3).map((specialty) => (
                            <span key={specialty} className="text-xs text-muted-foreground">
                              {specialty}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="mt-4">
                        <Button
                          asChild
                          variant="outline"
                          size="sm"
                          className="border-white/30 text-white hover:bg-white/10 uppercase tracking-wide text-xs font-semibold"
                        >
                          <Link href={`/instructors/${instructor.slug}`}>View Bio</Link>
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
