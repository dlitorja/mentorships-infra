"use client";

export const dynamic = "force-dynamic";

import React, { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Loader2 } from "lucide-react";
import { resolveKajabiOffers } from "@/lib/kajabi/offers";

/**
 * Native platform checkout is intentionally disabled for instructors for now.
 * Purchases for every instructor are routed to their canonical Kajabi offer on
 * home.huckleberry.art. This page never lists or selects native products, so
 * test packs cannot be reached through a /checkout link either.
 */
function CheckoutContent(): React.JSX.Element {
  const searchParams = useSearchParams();
  const instructorSlug = (searchParams.get("instructor") ?? "").trim();
  const mentorshipType = searchParams.get("type");
  const offers = instructorSlug ? resolveKajabiOffers(instructorSlug) : {};

  const offerEntries: Array<[string, string]> = [];
  if (mentorshipType === "one-on-one") {
    if (offers.oneOnOne) {
      offerEntries.push(["Buy 1-on-1 mentorship on Kajabi", offers.oneOnOne]);
    }
  } else if (mentorshipType === "group") {
    if (offers.group) {
      offerEntries.push(["Buy group mentorship on Kajabi", offers.group]);
    }
  } else {
    if (offers.oneOnOne) {
      offerEntries.push(["Buy 1-on-1 mentorship on Kajabi", offers.oneOnOne]);
    }
    if (offers.group) {
      offerEntries.push(["Buy group mentorship on Kajabi", offers.group]);
    }
  }

  const backHref = instructorSlug
    ? `/instructors/${instructorSlug}`
    : "/instructors";

  return (
    <div className="min-h-screen bg-background flex items-center justify-center px-4 py-12">
      <Card className="max-w-2xl w-full">
        <CardHeader>
          <CardTitle>Checkout</CardTitle>
          <CardDescription>Purchases are handled securely on Kajabi</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-muted-foreground">
            Native checkout is currently unavailable. Complete your purchase
            through the instructor&apos;s Kajabi offer.
          </p>

          {offerEntries.length > 0 ? (
            <div className="flex flex-col gap-3">
              {offerEntries.map(([label, url]) => (
                <Button key={url} asChild size="lg" className="vibrant-gradient-button transition-all">
                  <Link href={url} target="_blank" rel="noopener noreferrer">
                    {label}
                  </Link>
                </Button>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Visit the instructor profile or browse instructors to find an
              available Kajabi offer.
            </p>
          )}

          <div className="pt-4 border-t">
            <Link
              href={backHref}
              className="text-sm text-muted-foreground hover:text-foreground"
            >
              {instructorSlug ? "← Back to instructor profile" : "← Browse instructors"}
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export default function CheckoutPage(): React.JSX.Element {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-background flex items-center justify-center px-4 py-12">
          <Card className="max-w-2xl w-full">
            <CardHeader>
              <CardTitle>Checkout</CardTitle>
              <CardDescription>Loading...</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="flex justify-center py-8">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
              </div>
            </CardContent>
          </Card>
        </div>
      }
    >
      <CheckoutContent />
    </Suspense>
  );
}
