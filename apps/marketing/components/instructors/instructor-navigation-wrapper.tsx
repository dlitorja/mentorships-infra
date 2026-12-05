"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";

interface InstructorNavTarget {
  slug: string;
  name?: string;
}

interface InstructorNavigationWrapperProps {
  currentSlug: string;
  next?: InstructorNavTarget | null;
  previous?: InstructorNavTarget | null;
}

/**
 * Profile-page navigation. `next`/`previous` are computed server-side from
 * the live Convex roster, so the arrows never point at an instructor the
 * roster no longer lists.
 */
export function InstructorNavigationWrapper({
  currentSlug,
  next = null,
  previous = null,
}: InstructorNavigationWrapperProps): React.JSX.Element {
  const router = useRouter();
  const navRef = useRef({ next, previous });
  navRef.current = { next, previous };

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't handle arrow keys while typing or when a dialog is open.
      const target = e.target as HTMLElement;
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable ||
        document.querySelector('[role="dialog"]')
      ) {
        return;
      }

      if (e.key === "ArrowLeft" && navRef.current.previous) {
        e.preventDefault();
        router.push(`/instructors/${navRef.current.previous.slug}`);
      } else if (e.key === "ArrowRight" && navRef.current.next) {
        e.preventDefault();
        router.push(`/instructors/${navRef.current.next.slug}`);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [currentSlug, router]);

  return (
    <div className="mb-8 flex items-center justify-center gap-4">
      <Button asChild variant="default" size="lg" className="shadow-md hover:shadow-lg transition-shadow">
        <Link href="/instructors" className="flex items-center gap-2">
          ← View All Instructors
        </Link>
      </Button>

      <div className="flex items-center gap-3">
        {previous && (
          <Button asChild variant="default" size="lg" className="shadow-md hover:shadow-lg transition-shadow min-w-[3rem]">
            <Link href={`/instructors/${previous.slug}`} className="flex items-center justify-center">
              <ArrowLeft className="h-5 w-5" />
              <span className="sr-only">Previous instructor</span>
            </Link>
          </Button>
        )}
        {next && (
          <Button asChild variant="default" size="lg" className="shadow-md hover:shadow-lg transition-shadow min-w-[3rem]">
            <Link href={`/instructors/${next.slug}`} className="flex items-center justify-center">
              <ArrowRight className="h-5 w-5" />
              <span className="sr-only">Next instructor</span>
            </Link>
          </Button>
        )}
      </div>
    </div>
  );
}
