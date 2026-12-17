"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@/components/ui/carousel";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { InstructorImage } from "@/components/instructors/instructor-image";
import {
  usePublicInstructors,
  usePublicActiveProducts,
  type PublicInstructor,
} from "@/lib/queries/convex/use-instructors";
import { shuffleArray } from "@/lib/utils";
import {
  KAJABI_ONE_ON_ONE_CHECKOUT_URLS,
  formatInstructorPrice,
  getKajabiOneOnOneBillingInterval,
  getPurchaseButtonLabel,
  selectPublicOneOnOneProduct,
} from "@/lib/instructor-offers";

export function InstructorCarousel(): React.JSX.Element | null {
  const { data: instructors, isLoading } = usePublicInstructors();
  const { data: products } = usePublicActiveProducts();
  const [api, setApi] = useState<CarouselApi>();
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  const randomizedInstructors = useMemo<PublicInstructor[]>(
    () => shuffleArray(instructors),
    [instructors]
  );

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setPrefersReducedMotion(mq.matches);
    const handler = (e: MediaQueryListEvent) => setPrefersReducedMotion(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    if (!api || randomizedInstructors.length === 0 || prefersReducedMotion) return;

    const interval = setInterval(() => {
      api.scrollNext();
    }, 5000);

    return () => clearInterval(interval);
  }, [api, randomizedInstructors.length, prefersReducedMotion]);

  if (isLoading || randomizedInstructors.length === 0) {
    return (
      <div
        className="w-full h-64 animate-pulse bg-card rounded-lg"
        role="status"
        aria-busy="true"
        aria-label="Loading instructors..."
      >
        <span className="sr-only">Loading instructors…</span>
      </div>
    );
  }

  return (
    <Carousel
      setApi={setApi}
      opts={{
        align: "start",
        loop: true,
      }}
      className="w-full"
    >
      <CarouselContent className="-ml-4">
        {randomizedInstructors.map((instructor, index) => {
          if (!instructor.slug) return null;
          return (
            <CarouselItem
              key={instructor._id}
              className="pl-4 md:basis-1/2 lg:basis-1/3"
            >
              <div className="group">
                <Link
                  href={`/instructors/${instructor.slug}`}
                  className="relative aspect-[4/3] w-full overflow-hidden cursor-pointer block rounded-lg"
                >
                  <InstructorImage
                    src={instructor.profileImageUrl}
                    alt={`${instructor.name ?? "Instructor"} profile picture`}
                    priority={index === 0}
                  />
                  {instructor.isNew && (
                    <Badge
                      className="absolute top-4 left-4 bg-primary text-primary-foreground px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                      aria-label="New instructor"
                    >
                      NEW
                    </Badge>
                  )}
                  {instructor.available === false && (
                    <Badge
                      className="absolute top-4 left-4 bg-amber-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                      aria-label="Currently unavailable"
                    >
                      UNAVAILABLE
                    </Badge>
                  )}
                  {instructor.available !== false &&
                    (Boolean(instructor.isCompletelySoldOut) ||
                      (instructor.oneOnOneInventory ?? 0) === 0) && (
                      <Badge
                        className="absolute top-4 right-4 bg-red-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide"
                        aria-label="Sold out"
                      >
                        SOLD OUT
                      </Badge>
                    )}
                </Link>
                <div className="mt-4">
                  <h3 className="text-xl font-bold uppercase tracking-wider text-white">
                    {instructor.name}
                  </h3>
                  <p className="mt-1 text-xs uppercase tracking-wide text-muted-foreground">
                    {instructor.tagline}
                  </p>
                  {instructor.available === false ? (
                    <p className="mt-3 text-sm text-muted-foreground">Currently unavailable</p>
                  ) : Boolean(instructor.isCompletelySoldOut) ||
                    (instructor.oneOnOneInventory ?? 0) === 0 ? (
                    <p className="mt-3 text-sm font-bold text-red-500">SOLD OUT</p>
                  ) : (() => {
                    const product = selectPublicOneOnOneProduct(
                      products,
                      instructor._id
                    );
                    const interval = getKajabiOneOnOneBillingInterval(
                      instructor.slug ?? ""
                    );
                    return product ? (
                      <p className="mt-3 text-sm font-semibold text-white">
                        {formatInstructorPrice(product.price, interval)}
                      </p>
                    ) : null;
                  })()}
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {instructor.available !== false &&
                      instructor.useKajabiCheckout === true &&
                      !instructor.isCompletelySoldOut &&
                      (instructor.oneOnOneInventory ?? 0) > 0 &&
                      KAJABI_ONE_ON_ONE_CHECKOUT_URLS[instructor.slug ?? ""] &&
                      (() => {
                        const interval = getKajabiOneOnOneBillingInterval(
                          instructor.slug ?? ""
                        );
                        return (
                          <Button
                            asChild
                            size="sm"
                            className="bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold"
                          >
                            <Link
                              href={KAJABI_ONE_ON_ONE_CHECKOUT_URLS[instructor.slug ?? ""]}
                              target="_blank"
                              rel="noopener noreferrer"
                            >
                              {getPurchaseButtonLabel(interval)}
                            </Link>
                          </Button>
                        );
                      })()}
                    <Button
                      asChild
                      variant="outline"
                      size="sm"
                      className="border-white/30 text-white hover:bg-white/10 uppercase tracking-wide text-xs font-semibold"
                    >
                      <Link
                        href={`/instructors/${instructor.slug}`}
                        aria-label={`View bio for ${instructor.name}`}
                      >
                        View Bio
                      </Link>
                    </Button>
                  </div>
                </div>
              </div>
            </CarouselItem>
          );
        })}
      </CarouselContent>
      <CarouselPrevious className="hidden md:flex -left-4 bg-card border-border text-white hover:bg-card/80" />
      <CarouselNext className="hidden md:flex -right-4 bg-card border-border text-white hover:bg-card/80" />
    </Carousel>
  );
}
