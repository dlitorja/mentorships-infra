import { Suspense } from 'react';
import Image from 'next/image';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { ErrorBoundary } from '@/components/ui/error-boundary';
import { InstructorCarousel } from '@/components/instructors/instructor-carousel';
import { TestimonialsCarousel } from '@/components/testimonials/testimonials-carousel';
import { Footer } from '@/components/navigation/footer';

export default function HomePage(): React.JSX.Element {
  return (
    <>
      <main className="min-h-screen bg-background text-foreground">
        {/* Hero Section */}
        <section className="py-24 px-4">
          <div className="mx-auto max-w-4xl text-center">
            <div className="mb-8 flex justify-center">
              <div className="relative h-24 w-auto" style={{ width: '172px' }}>
                <Image
                  src="/logo_bad2.png"
                  alt="Huckleberry Art"
                  fill
                  style={{ objectFit: 'contain' }}
                  className="brightness-0 invert"
                  priority
                />
              </div>
            </div>
            <h1 className="section-title mb-6">Huckleberry Art Mentorships</h1>
            <p className="text-lg text-muted-foreground mb-10 max-w-2xl mx-auto">
              Learn from established industry and indie artists
            </p>
            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              <Button asChild size="lg" className="bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide font-semibold">
                <Link href="/instructors">View All Instructors</Link>
              </Button>
              <Button asChild size="lg" variant="outline" className="border-white/30 text-white hover:bg-white/10 uppercase tracking-wide font-semibold">
                <Link href="#how-it-works">How It Works</Link>
              </Button>
            </div>
          </div>
        </section>

        {/* Instructors Carousel */}
        <section id="instructors" className="py-20 px-4">
          <div className="mx-auto max-w-7xl">
            <ErrorBoundary fallback={<div className="w-full h-32 bg-card rounded-xl flex items-center justify-center"><p className="text-muted-foreground text-sm">Unable to load instructors.</p></div>}>
              <InstructorCarousel />
            </ErrorBoundary>
          </div>
        </section>

{/* How it works */}
        <section id='how-it-works' className='py-20 px-4 border-t border-border bg-card'>
          <div className='mx-auto max-w-5xl'>
            <h2 className='section-title mb-12 text-white'>How It Works</h2>
            <div className='grid gap-8 md:grid-cols-3'>
              <div className='text-center p-6'>
                <div className='w-16 h-16 mx-auto mb-6 rounded-full bg-primary/20 flex items-center justify-center'>
                  <span className='text-2xl font-bold text-primary'>1</span>
                </div>
                <h3 className='text-xl font-semibold uppercase tracking-wide mb-3 text-white'>Choose an Instructor</h3>
                <p className='text-muted-foreground leading-relaxed'>
                  Browse profiles, portfolios, and specialties to find your best fit.
                </p>
              </div>
              <div className='text-center p-6'>
                <div className='w-16 h-16 mx-auto mb-6 rounded-full bg-primary/20 flex items-center justify-center'>
                  <span className='text-2xl font-bold text-primary'>2</span>
                </div>
                <h3 className='text-xl font-semibold uppercase tracking-wide mb-3 text-white'>Purchase a Mentorship Subscription</h3>
                <p className='text-muted-foreground leading-relaxed'>
                  When you&apos;re ready, complete your purchase on the instructor&apos;s offer page.
                </p>
              </div>
              <div className='text-center p-6'>
                <div className='w-16 h-16 mx-auto mb-6 rounded-full bg-primary/20 flex items-center justify-center'>
                  <span className='text-2xl font-bold text-primary'>3</span>
                </div>
                <h3 className='text-xl font-semibold uppercase tracking-wide mb-3 text-white'>Start Your Mentorship</h3>
                <p className='text-muted-foreground leading-relaxed'>
                  After your purchase is completed, you&apos;ll receive onboarding details in your email inbox to get started.
                </p>
              </div>
            </div>
          </div>
        </section>

{/* Testimonials */}
        <section id='testimonials' className='py-20 px-4 border-t border-border'>
          <div className='mx-auto max-w-7xl'>
            <h2 className='section-title mb-4 text-white'>What Students Say</h2>
            <p className='text-center text-muted-foreground mb-12 max-w-2xl mx-auto'>
              Real feedback from students who have worked with our instructors
            </p>
            <ErrorBoundary fallback={<div className='w-full h-32 bg-card rounded-xl flex items-center justify-center'><p className='text-muted-foreground text-sm'>Unable to load testimonials.</p></div>}>
              <Suspense fallback={<div className='w-full h-32 bg-card rounded-xl animate-pulse' />}>
                <TestimonialsCarousel />
              </Suspense>
            </ErrorBoundary>
          </div>
        </section>

{/* CTA */}
        <section className='py-20 px-4 border-t border-border bg-card'>
          <div className='mx-auto max-w-3xl text-center'>
            <h2 className='section-title mb-6 text-white'>Ready to Get Started?</h2>
            <p className='text-muted-foreground mb-8 text-lg'>
              Explore instructors and choose the mentorship that fits your goals.
            </p>
            <Button asChild size='lg' className='bg-primary text-primary-foreground hover:bg-primary/90 uppercase tracking-wide font-semibold'>
              <Link href='/instructors'>Browse Instructors</Link>
            </Button>
          </div>
        </section>
      </main>
      <Footer />
    </>
  );
}
