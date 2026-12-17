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
import {
  getKajabiOneOnOneBillingInterval,
  resolveKajabiOffers,
} from "@/lib/kajabi/offers";
import { getPurchaseButtonLabel } from "@/lib/instructor-offers";
import {
  useCheckoutInstructorBySlug,
  useInstructorBySlug,
} from "@/lib/queries/convex/use-instructors";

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
  const {
    data: instructorData,
    isLoading: isLoadingInstructor,
  } = useCheckoutInstructorBySlug(instructorSlug);
  const { data: publicInstructor } = useInstructorBySlug(instructorSlug);
  const offers = instructorSlug
    ? resolveKajabiOffers(instructorSlug, {
        oneOnOne:
          publicInstructor?.kajabiCheckoutUrlOneOnOne ??
          instructorData?.kajabiCheckoutUrlOneOnOne,
        group:
          publicInstructor?.kajabiCheckoutUrlGroup ??
          instructorData?.kajabiCheckoutUrlGroup,
      })
    : {};

  const instructorUnavailable =
    Boolean(instructorSlug) &&
    !isLoadingInstructor &&
    instructorData !== null &&
    (instructorData?.available === false || instructorData?.isActive === false);
  const instructorNotFound =
    Boolean(instructorSlug) &&
    !isLoadingInstructor &&
    instructorData === null;
  const oneOnOneInventory =
    instructorData?.oneOnOneInventory ??
    publicInstructor?.oneOnOneInventory ??
    0;
  const groupInventory =
    instructorData?.groupInventory ?? publicInstructor?.groupInventory ?? 0;
  const selectedOfferSoldOut =
    Boolean(instructorSlug) &&
    !isLoadingInstructor &&
    instructorData !== null &&
    !instructorUnavailable &&
    (mentorshipType === "one-on-one"
      ? oneOnOneInventory === 0
      : mentorshipType === "group"
        ? groupInventory === 0
        : !(
            (Boolean(offers.oneOnOne) && oneOnOneInventory > 0) ||
            (Boolean(offers.group) && groupInventory > 0)
          ));

  const oneOnOneButtonLabel = getPurchaseButtonLabel(
    getKajabiOneOnOneBillingInterval(instructorSlug)
  );
  const offerEntries: Array<[string, string]> = [];
  if (!selectedOfferSoldOut) {
    if (mentorshipType === "one-on-one") {
      if (offers.oneOnOne && oneOnOneInventory > 0) {
        offerEntries.push([oneOnOneButtonLabel, offers.oneOnOne]);
      }
    } else if (mentorshipType === "group") {
      if (offers.group && groupInventory > 0) {
        offerEntries.push(["Purchase Group Mentorship Subscription", offers.group]);
      }
    } else {
      if (offers.oneOnOne && oneOnOneInventory > 0) {
        offerEntries.push([oneOnOneButtonLabel, offers.oneOnOne]);
      }
      if (offers.group && groupInventory > 0) {
        offerEntries.push(["Purchase Group Mentorship Subscription", offers.group]);
      }
    }
  }

  if (
    Boolean(instructorSlug) &&
    (isLoadingInstructor || (instructorData !== null && publicInstructor === undefined))
  ) {
    return (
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
    );
  }

  if (instructorUnavailable || instructorNotFound || selectedOfferSoldOut) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center px-4 py-12">
        <Card className="max-w-2xl w-full">
          <CardHeader>
            <CardTitle>Checkout</CardTitle>
            <CardDescription>
              {instructorUnavailable
                ? "Currently unavailable"
                : selectedOfferSoldOut
                  ? "Sold out"
                  : "Instructor not available for checkout"}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-muted-foreground">
              {instructorUnavailable
                ? "This instructor isn't accepting new students right now."
                : selectedOfferSoldOut
                  ? "This mentorship is currently sold out. Join the waitlist on the instructor profile to be notified when a spot opens."
                  : "This instructor link may be out of date, or the instructor may have left the platform."}
            </p>
            <Button asChild variant="outline">
              <Link href="/instructors">Browse instructors</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const actionableOffers = instructorUnavailable || instructorNotFound || selectedOfferSoldOut
    ? []
    : offerEntries;
  const backHref =
    instructorSlug && !instructorNotFound && !instructorUnavailable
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

          {actionableOffers.length > 0 ? (
            <div className="flex flex-col gap-3">
              {actionableOffers.map(([label, url]) => (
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
              {instructorSlug && !instructorNotFound && !instructorUnavailable
                ? "← Back to instructor profile"
                : "← Browse instructors"}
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
