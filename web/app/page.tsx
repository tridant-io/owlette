import dynamic from 'next/dynamic';
import { headers } from 'next/headers';
import {
  LandingHeader,
  HeroSection,
  UseCaseSection,
  PricingSection,
  LandingFooter,
} from '@/components/landing';
import { ProductTour } from '@/components/landing/ProductTour';
import { PRODUCT_JSONLD } from '@/lib/product-facts';
import { landingDownloadPlatforms } from '@/lib/latestInstaller.server';
import { pickHeroHeadline } from '@/lib/heroHeadlines';

// Lazy-load below-fold sections to reduce initial JS bundle
const DeveloperSection = dynamic(() => import('@/components/landing/DeveloperSection').then(m => ({ default: m.DeveloperSection })));
const FeatureGrid = dynamic(() => import('@/components/landing/FeatureGrid').then(m => ({ default: m.FeatureGrid })));
const ProofStrip = dynamic(() => import('@/components/landing/ProofStrip').then(m => ({ default: m.ProofStrip })));
const FAQSection = dynamic(() => import('@/components/landing/FAQSection').then(m => ({ default: m.FAQSection })));

// Landing-page structured data — single-sourced from lib/product-facts.ts so the
// markup, /llms.txt, /for-ai.json, and the /for-ai page can't drift apart.
const jsonLd = PRODUCT_JSONLD;

export default async function LandingPage() {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  const heroHeadline = pickHeroHeadline();
  const downloadPlatforms = await landingDownloadPlatforms();

  return (
    <div className="min-h-screen relative">
      {/* suppressHydrationWarning: browsers blank the `nonce` content attribute
          once the element is inserted (the value moves to the `.nonce` IDL
          property, so CSS attribute selectors can't exfiltrate it). React's
          hydration diff reads the attribute, sees "", and reports a mismatch
          against the nonce it rendered — a false positive, since the browser
          has already applied the real value. */}
      <script
        nonce={nonce}
        type="application/ld+json"
        suppressHydrationWarning
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />
      {/* Page-wide dot grid background */}
      <div className="fixed inset-0 dot-grid opacity-30 pointer-events-none" />
      <LandingHeader downloadPlatforms={downloadPlatforms} />
      <main>
        <ProductTour>
          <HeroSection headline={heroHeadline} />
          <UseCaseSection />
        </ProductTour>
        <DeveloperSection />
        <FeatureGrid />
        <PricingSection />
        <ProofStrip />
        <FAQSection />
      </main>
      <LandingFooter />
    </div>
  );
}
