"use client";

import { useEffect, useMemo, useState } from 'react';
import { useSuspenseQuery } from '@tanstack/react-query';
import Image from 'next/image';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { convexQuery } from '@convex-dev/react-query';
import { api } from '@/convex/_generated/api';
import type { PublicInstructor } from '@/lib/queries/convex/use-instructors';
import { usePublicActiveProducts } from '@/lib/queries/convex/use-products';
import { getKajabiOneOnOneBillingInterval, resolveKajabiOffers } from '@/lib/kajabi/offers';
import {
  formatInstructorPrice,
  getPurchaseButtonLabel,
  selectPublicOneOnOneProduct,
} from '@/lib/instructor-offers';

function getPriorityIds(instructors: PublicInstructor[]): Set<string> {
  return new Set(
    instructors
      .slice()
      .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
      .slice(0, 6)
      .map((i) => i._id)
  );
}

function InstructorCardImage({ instructor, priority, soldOut, unavailable }: { instructor: PublicInstructor; priority: boolean; soldOut: boolean; unavailable: boolean }) {
  const [hasError, setHasError] = useState(false);
  // Use an in-repo SVG placeholder that always exists
  const placeholder = "/placeholder-instructor.svg";
  const src = hasError ? placeholder : (instructor.profileImageUrl || placeholder);

  useEffect(() => {
    setHasError(false);
  }, [instructor.profileImageUrl]);

  return (
    <Link
      href={`/instructors/${instructor.slug}`}
      className='relative aspect-[4/3] w-full overflow-hidden cursor-pointer flex-shrink-0 rounded-lg'
    >
      <Image
        src={src}
        alt={`${instructor.name} profile picture`}
        fill
        className='object-cover transition-transform hover:scale-105'
        sizes='(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw'
        priority={priority}
        onError={() => setHasError(true)}
      />
      {unavailable && (
        <div
          aria-label='Currently unavailable'
          className='absolute top-2 left-2 bg-amber-600/90 text-white text-xs font-semibold px-2 py-1 rounded shadow-sm'
        >
          UNAVAILABLE
        </div>
      )}
      {soldOut && !unavailable && (
        <div
          aria-label='Sold out'
          className='absolute top-2 right-2 bg-red-600/90 text-white text-xs font-semibold px-2 py-1 rounded shadow-sm'
        >
          SOLD OUT
        </div>
      )}
    </Link>
  );
}

export function InstructorGrid(): React.JSX.Element {
  const { data: instructors } = useSuspenseQuery(
    convexQuery(api.instructors.getPublicInstructors, {})
  );
  const { data: productsData } = usePublicActiveProducts();

  const priorityIds = getPriorityIds(instructors);
  // Keep paused instructors visible but after the available roster. Memoized
  // so the storage effect below does not run on every render.
  const ordered = useMemo(
    () =>
      [...instructors].sort(
        (a, b) => Number(a.available === false) - Number(b.available === false)
      ),
    [instructors]
  );

  useEffect(() => {
    sessionStorage.setItem('instructorOrder', JSON.stringify(ordered.map((i) => i.slug)));
  }, [ordered]);

  return (
    <div className='grid gap-8 md:grid-cols-2 lg:grid-cols-3'>
      {ordered.map((instructor) => {
        const unavailable = instructor.available === false;
        const oneOnOneInventory = instructor.oneOnOneInventory ?? 0;
        const soldOut = !unavailable && (Boolean(instructor.isCompletelySoldOut) || oneOnOneInventory === 0);
        const slug = instructor.slug ?? '';
        const product = selectPublicOneOnOneProduct(productsData, instructor._id);
        const offerUrl = resolveKajabiOffers(slug).oneOnOne;
        const billingInterval = getKajabiOneOnOneBillingInterval(slug);
        const priceLabel = product
          ? formatInstructorPrice(product.price, billingInterval)
          : null;
        return (
        <div
          key={instructor._id}
          className='flex flex-col'
        >
          <InstructorCardImage
            instructor={instructor}
            priority={priorityIds.has(instructor._id)}
            soldOut={soldOut}
            unavailable={unavailable}
          />

          <div className='pt-4 text-center'>
            <h3 className='text-lg font-bold uppercase tracking-wide'>{instructor.name}</h3>
            <p className='mt-1 text-sm text-muted-foreground uppercase tracking-wide'>{instructor.tagline}</p>

            {soldOut ? (
              <p className='mt-3 text-sm font-bold text-red-500'>SOLD OUT</p>
            ) : unavailable ? (
              <p className='mt-3 text-sm text-muted-foreground'>Currently unavailable</p>
            ) : priceLabel ? (
              <p className='mt-3 text-sm font-semibold'>{priceLabel}</p>
            ) : null}

            <div className='mt-4 flex flex-wrap justify-center items-center gap-2'>
              {!soldOut && !unavailable && instructor.useKajabiCheckout === true && offerUrl && priceLabel ? (
                <Button asChild size='sm' className='bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold'>
                  <Link href={offerUrl} target='_blank' rel='noopener noreferrer'>
                    {getPurchaseButtonLabel(billingInterval)}
                  </Link>
                </Button>
              ) : null}
              <Button asChild variant='outline' size='sm' className='border-white/30 text-white hover:bg-white/10 uppercase tracking-wide text-xs'>
                <Link href={`/instructors/${slug}`}>View Bio</Link>
              </Button>
            </div>
          </div>
        </div>
        );
      })}
    </div>
  );
}
