"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Quote } from "lucide-react";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from "@/components/ui/carousel";
import {
  usePublicTestimonials,
  type PublicTestimonial,
} from "@/lib/queries/convex/use-instructors";
import { shuffleArray } from "@/lib/utils";

interface TestimonialWithInstructor extends PublicTestimonial {
  instructorName: string;
  instructorSlug: string;
}

export function TestimonialsCarousel(): React.JSX.Element | null {
  const { data: testimonials, isLoading } = usePublicTestimonials();
  const [api, setApi] = useState<CarouselApi>();

  const randomizedTestimonials = useMemo<TestimonialWithInstructor[]>(() => {
    const rows = (testimonials ?? []) as PublicTestimonial[];
    const eligible = rows.filter(
      (testimonial): testimonial is TestimonialWithInstructor =>
        typeof testimonial.instructorName === "string" &&
        testimonial.instructorName.length > 0 &&
        typeof testimonial.instructorSlug === "string" &&
        testimonial.instructorSlug.length > 0
    );
    return shuffleArray(eligible);
  }, [testimonials]);

  // Auto-rotate carousel every 6 seconds
  useEffect(() => {
    if (!api || randomizedTestimonials.length === 0) return;

    const interval = setInterval(() => {
      api.scrollNext(); // loop: true handles wrap-around
    }, 6000);

    return () => clearInterval(interval);
  }, [api, randomizedTestimonials.length]);

  if (isLoading || randomizedTestimonials.length === 0) {
    return (
      <div
        className="w-full h-64 animate-pulse bg-card rounded-lg"
        aria-label="Loading testimonials..."
      />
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
        {randomizedTestimonials.map((testimonial, index) => (
          <CarouselItem
            key={`${testimonial.instructorSlug}-${testimonial.author}-${index}`}
            className="pl-4 md:basis-1/2 lg:basis-1/3"
          >
            <div className="rounded-lg bg-card p-6 h-full flex flex-col border border-border">
              <Quote className="h-5 w-5 text-primary mb-4 flex-shrink-0" />
              <div className="text-white/90 leading-relaxed mb-4 flex-grow text-sm">
                {testimonial.text.split("\n\n").map((paragraph, pIndex, paragraphs) => (
                  <p key={pIndex} className={pIndex > 0 ? "mt-3" : ""}>
                    {pIndex === 0 && '"'}
                    {paragraph}
                    {pIndex === paragraphs.length - 1 && '"'}
                  </p>
                ))}
              </div>
              <footer className="mt-4 text-sm flex-shrink-0 border-t border-border pt-4">
                <p className="font-semibold uppercase tracking-wide text-white text-xs">
                  {testimonial.author}
                </p>
                {testimonial.role && (
                  <p className="text-xs mt-1 text-muted-foreground">{testimonial.role}</p>
                )}
                <Link
                  href={`/instructors/${testimonial.instructorSlug}`}
                  className="text-xs text-primary hover:text-primary/80 mt-2 inline-block transition-colors uppercase tracking-wide"
                >
                  Learn from {testimonial.instructorName}
                </Link>
              </footer>
            </div>
          </CarouselItem>
        ))}
      </CarouselContent>
      <CarouselPrevious className="hidden md:flex -left-4 bg-card border-border text-white hover:bg-card/80" />
      <CarouselNext className="hidden md:flex -right-4 bg-card border-border text-white hover:bg-card/80" />
    </Carousel>
  );
}
