import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { SwoopLogo } from '@/components/swoop/SwoopLockup';
import { ProductTour } from './ProductTour';

export function SwoopSection() {
  return (
    <section id="swoop" aria-labelledby="swoop-heading" className="relative mt-16 px-4 py-8 sm:mt-24 sm:px-6">
      <div className="mx-auto grid max-w-6xl items-center gap-8 lg:grid-cols-[2fr_3fr] lg:gap-14">
        <div className="mx-auto max-w-xl text-center lg:text-left">
          <div className="mb-3 flex items-center justify-center gap-2 text-xl font-semibold tracking-tight lg:justify-start">
            <SwoopLogo size={28} />
            <span className="-translate-y-px">swoop</span>
          </div>
          <h2 id="swoop-heading" className="section-headline mb-4 text-balance leading-tight text-foreground">
            remote desktop, built in.
          </h2>
          <p className="section-subheadline text-pretty">
            see a Windows PC or Mac live in your browser or the swoop app.
            use your mouse and keyboard to close a stray dialog and get the show back on screen.
          </p>
          <p className="mt-4 text-pretty leading-relaxed text-muted-foreground">
            give teammates view-only access or let them take control with a second factor.
            every session is logged.
          </p>
          <Link
            href="/docs/dashboard/swoop"
            className="group mt-6 inline-flex items-center gap-1.5 text-accent-cyan transition-colors hover:text-accent-cyan-hover"
          >
            read the swoop guide
            <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
          </Link>
        </div>
        <ProductTour
          swoopPreview={
            <Image
              src="/landing-screens/swoop.webp"
              alt="swoop showing a live stage visual on a Windows desktop in view-only mode"
              width={1440}
              height={810}
              sizes="(min-width: 1200px) 658px, (min-width: 1024px) 56vw, 100vw"
              className="h-auto w-full"
              quality={90}
            />
          }
        />
      </div>
    </section>
  );
}
