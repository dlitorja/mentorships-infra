"use client";

import { useCallback, useEffect, useMemo, useState } from 'react';
import Image from 'next/image';
import Link from 'next/link';

import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
  type CarouselApi,
} from '@/components/ui/carousel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { usePublicInstructors } from '@/lib/queries/convex/use-instructors';
import { usePublicActiveProducts } from '@/lib/queries/convex/use-products';
import { getKajabiOneOnOneBillingInterval, resolveKajabiOffers } from '@/lib/kajabi/offers';
import {
  formatInstructorPrice,
  getPurchaseButtonLabel,
  selectPublicOneOnOneProduct,
} from '@/lib/instructor-offers';
import { shuffle } from '@/lib/utils/shuffle';

/**
 * Auto-scrolling instructor carousel for the landing page.
 * Shows current Kajabi pricing/availability and routes available 1-on-1
 * mentorships directly to their canonical Kajabi checkout. Sold-out and
 * unavailable instructors never present a bookable price or purchase button.
 */
export function InstructorCarousel(): React.JSX.Element {
  const { data: instructorsData, isLoading } = usePublicInstructors();
  const { data: productsData } = usePublicActiveProducts();
  const [api, setApi] = useState<CarouselApi>();
  const [paused, setPaused] = useState(false);
  const [prefersReducedMotion, setPrefersReducedMotion] = useState(false);

  const instructors = useMemo(() => {
    if (!instructorsData) return [];
    return shuffle(instructorsData);
  }, [instructorsData]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setPrefersReducedMotion(mq.matches);
    const handler = (_e: MediaQueryListEvent) => setPrefersReducedMotion(mq.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const startInterval = useCallback(() => {
    if (!api || instructors.length === 0 || prefersReducedMotion || paused) return;
    const interval = setInterval(() => {
      api.scrollNext();
    }, 5000);
    return () => clearInterval(interval);
  }, [api, instructors.length, prefersReducedMotion, paused]);

  useEffect(() => {
    return startInterval();
  }, [startInterval]);

  if (isLoading || instructors.length === 0) {
    return (
      <div className='w-full h-32 flex items-center justify-center bg-card rounded-xl'>
        <p className='text-muted-foreground text-sm'>{isLoading ? 'Loading instructors...' : 'No instructors available'}</p>
      </div>
    );
  }

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => {
        const next = e.relatedTarget;
        if (!(next instanceof Node) || !e.currentTarget.contains(next)) {
          setPaused(false);
        }
      }}
    >
      <Carousel
        setApi={setApi}
        opts={{ align: 'start', loop: true }}
        className='w-full'
      >
        <CarouselContent className='-ml-4'>
          {instructors.map((instructor, index) => {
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
            <CarouselItem
              key={instructor._id}
              className='pl-4 md:basis-1/2 lg:basis-1/3'
            >
              <div className='group'>
                <Link
                  href={`/instructors/${slug}`}
                  className='relative aspect-[4/3] w-full overflow-hidden cursor-pointer block rounded-lg'
                >
                  <Image
                    src={instructor.profileImageUrl || '/placeholder-instructor.svg'}
                    alt={`${instructor.name} profile picture`}
                    fill
                    className='object-cover transition-transform duration-300 group-hover:scale-105'
                    sizes='(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw'
                    priority={index === 0}
                  />
                  {unavailable && (
                    <Badge
                      className='absolute top-4 left-4 bg-amber-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide'
                      aria-label='Currently unavailable'
                    >
                      UNAVAILABLE
                    </Badge>
                  )}
                  {soldOut && (
                    <Badge
                      className='absolute top-4 right-4 bg-red-600 text-white px-3 py-1 rounded text-xs font-semibold uppercase tracking-wide'
                      aria-label='Sold out'
                    >
                      SOLD OUT
                    </Badge>
                  )}
                </Link>
                <div className='mt-4'>
                  <h3 className='text-xl font-bold uppercase tracking-wider text-white'>{instructor.name}</h3>
                  <p className='mt-1 text-xs uppercase tracking-wide text-muted-foreground'>{instructor.tagline}</p>

                  {soldOut ? (
                    <p className='mt-3 text-sm font-bold text-red-500'>SOLD OUT</p>
                  ) : unavailable ? (
                    <p className='mt-3 text-sm text-muted-foreground'>Currently unavailable</p>
                  ) : priceLabel ? (
                    <p className='mt-3 text-sm font-semibold text-white'>{priceLabel}</p>
                  ) : null}

                  <div className='mt-4 flex flex-wrap items-center gap-2'>
                    {!soldOut && !unavailable && instructor.useKajabiCheckout === true && offerUrl && priceLabel ? (
                      <Button asChild size='sm' className='bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide text-xs font-semibold'>
                        <Link href={offerUrl} target='_blank' rel='noopener noreferrer'>
                          {getPurchaseButtonLabel(billingInterval)}
                        </Link>
                      </Button>
                    ) : null}
                    <Button asChild variant='outline' size='sm' className='border-white/30 text-white hover:bg-white/10 uppercase tracking-wide text-xs font-semibold'>
                      <Link href={`/instructors/${slug}`} aria-label={`View bio for ${instructor.name}`}>View Bio</Link>
                    </Button>
                  </div>
                </div>
              </div>
            </CarouselItem>
            );
          })}
        </CarouselContent>
        <CarouselPrevious className='hidden md:flex -left-4 bg-card border-border text-white hover:bg-card/80' aria-label='Previous instructor' />
        <CarouselNext className='hidden md:flex -right-4 bg-card border-border text-white hover:bg-card/80' aria-label='Next instructor' />
      </Carousel>
    </div>
  );
}
