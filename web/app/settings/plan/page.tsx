'use client';

/**
 * /settings/plan — the signed-in user's account as an owner who pays for sites
 * (adr 0018): their trial, how much of owlette free they use, each site they
 * own with its plan, and the prices. every 402 `plan_required` points here
 * (`upgradeUrl`).
 *
 * nothing is bought here: each site row links to that site's billing section,
 * where its owner upgrades, switches or stops. linking an existing tridant
 * account comes back here with its result in `?link=`.
 *
 * while plans are not enforced the page says so and nothing else.
 */

import Link from 'next/link';
import { Suspense, useEffect, useId, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { CreditCard, Loader2 } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { usePlan } from '@/hooks/usePlan';
import { useSendVerification } from '@/hooks/useSendVerification';
import { PageCascade } from '@/components/PageCascade';
import { PageHeader } from '@/components/PageHeader';
import { LinkNotice, useLinkResult } from '@/components/plan/LinkResult';
import { PlanBadge } from '@/components/plan/PlanBadge';
import { LINK_TRIDANT_HREF } from '@/components/plan/TrialBanner';
import { siteBillingPath } from '@/components/plan/UpgradeGate';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import type { AccountPlanFree, AccountPlanOn, AccountPlanSite } from '@/lib/planResponse';
import { PRICING_FACTS, perMachineMonth } from '@/lib/product-facts';
import { formatDay } from '@/lib/timeUtils';

const SUPPORT_HREF = 'mailto:support@tridant.io';

/** a billing period starts and ends at a UTC midnight, so its days are UTC days. */
const utcDay = (ms: number) => formatDay(ms, { year: false, utc: true });
// a period ends at the next month's first instant; its last day is the day before.
const lastUtcDay = (endMs: number) => utcDay(endMs - 1);

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="mb-3 text-sm font-medium text-foreground">
        {title}
      </h2>
      {children}
    </section>
  );
}

const ON_FREE = "a site you haven't upgraded is on owlette free.";

function TrialCard({ plan }: { plan: AccountPlanOn }) {
  const { send, sending } = useSendVerification();
  const { status, endsAt } = plan.trial;

  let title: string;
  let detail: string;
  let action: ReactNode = null;
  if (status === 'active') {
    title = endsAt === null ? 'pro trial' : `pro trial until ${formatDay(endsAt)}`;
    detail = "it covers every site you own. when it ends, a site you haven't upgraded goes to owlette free.";
  } else if (status === 'unverified') {
    title = `verify your email to start your ${PRICING_FACTS.trialDays}-day pro trial`;
    detail = 'no card needed. until you do, your account is on owlette free.';
    action = (
      <Button type="button" size="sm" onClick={send} disabled={sending}>
        {sending ? 'sending...' : 'send verification email'}
      </Button>
    );
  } else if (status === 'link_required') {
    title = 'this email already has a tridant account';
    if (plan.linkAvailable) {
      detail =
        "link it to this owlette account to start your pro trial or upgrade a site. you sign in to tridant to confirm it's yours.";
      action = (
        <Button asChild size="sm">
          {/* an api route that redirects to tridant id: a plain anchor, never a prefetched Link */}
          <a href={LINK_TRIDANT_HREF}>link it</a>
        </Button>
      );
    } else {
      detail =
        "it has to be linked to this owlette account before a trial or an upgrade, and linking isn't available here yet.";
      action = (
        <Button asChild variant="outline" size="sm">
          <a href={SUPPORT_HREF}>contact support</a>
        </Button>
      );
    }
  } else if (status === 'ended' && endsAt !== null) {
    title = `your pro trial ended ${formatDay(endsAt)}`;
    detail = ON_FREE;
  } else if (status === 'ended') {
    // an account that was paying before it ever read its plan.
    title = 'no pro trial';
    detail = `this account was already paying for a site, so no trial started. ${ON_FREE}`;
  } else if (status === 'used') {
    title = 'no pro trial';
    detail = `this account's pro trial was already used on an earlier tridant account. ${ON_FREE}`;
  } else {
    title = "your pro trial hasn't started";
    detail = `owlette tries again when this page loads. until then, ${ON_FREE}`;
  }

  return (
    <Card data-testid="trial-card" data-trial-state={status} className="gap-0 py-0">
      <div className="flex flex-col items-start gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <div className="min-w-0">
          <p className="text-lg font-semibold text-foreground">{title}</p>
          <p className="mt-1 text-sm text-muted-foreground">{detail}</p>
        </div>
        {action}
      </div>
    </Card>
  );
}

function FreeUsage({ free }: { free: AccountPlanFree }) {
  const usage = [
    { label: 'sites', used: free.sitesUsed, limit: free.sitesLimit },
    { label: 'machines', used: free.machinesUsed, limit: free.machinesLimit },
  ];
  return (
    <Card data-testid="free-usage" className="gap-0 py-0">
      <dl className="grid grid-cols-2 gap-x-6 px-4 py-4 sm:px-6">
        {usage.map(({ label, used, limit }) => (
          <div key={label}>
            <dt className="text-sm text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-lg font-medium text-foreground">
              {limit === null ? `${used} (unlimited)` : `${used} of ${limit}`}
            </dd>
          </div>
        ))}
      </dl>
      <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
        the sites you own that aren&apos;t billed or in a trial share this allowance. every further site you
        create goes on core or pro.
      </p>
    </Card>
  );
}

function siteDetails(site: AccountPlanSite): string[] {
  const details: string[] = [];
  if (site.tier === null) {
    const unread =
      site.reason === 'unreachable' || site.reason === 'rejected' || site.reason === 'malformed_response';
    details.push(
      unread ? "unrestricted: its plan couldn't be read just now" : "unrestricted: plans aren't enforced for this site",
    );
  }
  if (site.billing && site.tier !== null && site.tier !== site.billing.tier) {
    details.push(`billed as ${site.billing.tier}`);
  }
  if (site.period) details.push(`billing period ${utcDay(site.period.start)} – ${lastUtcDay(site.period.end)}`);
  if (site.activeMachinesThisPeriod !== null) {
    details.push(
      `${plural(site.activeMachinesThisPeriod, 'active machine')} ${site.period ? 'this period' : 'this month'}`,
    );
  }
  if (site.billing?.endsAt) details.push(`billed until ${lastUtcDay(site.billing.endsAt)}`);
  return details;
}

function Sites({ sites }: { sites: AccountPlanSite[] }) {
  if (sites.length === 0) {
    return (
      <Card className="gap-0 px-4 py-4 sm:px-6">
        <p className="text-sm text-muted-foreground">you don&apos;t own a site yet.</p>
      </Card>
    );
  }
  return (
    <Card className="gap-0 py-0">
      <ul className="divide-y divide-border">
        {sites.map((site) => (
          // no wrap: the details wrap beside the button, so every row keeps its button on the right
          <li
            key={site.siteId}
            data-testid={`plan-site-${site.siteId}`}
            className="flex items-center justify-between gap-x-4 px-4 py-3 sm:px-6"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">{site.name}</span>
                {/* a site whose plan is not enforced has no plan to name */}
                {site.tier !== null && <PlanBadge tier={site.tier} />}
                {site.standing === 'past_due' && <Badge variant="destructive">past due</Badge>}
              </div>
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                {siteDetails(site).map((detail) => (
                  <span key={detail}>{detail}</span>
                ))}
              </p>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link href={siteBillingPath(site.siteId)} aria-label={`billing for ${site.name}`}>
                billing
              </Link>
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Prices({ plan }: { plan: AccountPlanOn }) {
  const { portalUrl } = plan;
  return (
    <Card data-testid="plan-prices" className="gap-0 py-0">
      <ul className="divide-y divide-border">
        {(['core', 'pro'] as const).map((tier) => {
          const places = plan.foundersRemaining?.[tier] ?? 0;
          // tridant id keeps the rate for an owner who holds it, past the cap
          const held = plan.foundersHeld?.[tier] === true;
          const founders = perMachineMonth(PRICING_FACTS[tier].founders);
          return (
            // the tier keeps its own column, so a price that wraps stays beside it
            <li key={tier} className="flex items-baseline gap-x-4 px-4 py-3 sm:px-6">
              <span className="w-10 shrink-0 text-sm font-medium text-foreground">{tier}</span>
              <span className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-sm">
                <span className="text-foreground">
                  {perMachineMonth(PRICING_FACTS[tier].list)}
                  {/* a narrow column breaks after the comma, never inside "3-machine" */}
                  {tier === 'pro' && (
                    <>
                      , <span className="whitespace-nowrap">{PRICING_FACTS.pro.minMachines}-machine minimum</span>
                    </>
                  )}
                </span>
                {held ? (
                  <span className="text-muted-foreground">your founders price {founders}</span>
                ) : (
                  places > 0 && (
                    <span className="text-muted-foreground">
                      founders price {founders}, {plural(places, 'place')} left
                    </span>
                  )
                )}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
        each site is billed on its own, {PRICING_FACTS.billingUnit}. {PRICING_FACTS.activeMachine}, and a
        billing period is a calendar month from the 1st, 00:00 UTC. to upgrade a site, or switch or stop
        its billing, open its billing section.
      </p>
      {portalUrl && (
        <p className="border-t border-border px-4 py-3 text-xs text-muted-foreground sm:px-6">
          invoices and your card are in{' '}
          <a
            href={`${portalUrl}/billing`}
            target="_blank"
            rel="noopener noreferrer"
            className="hl-link text-accent-cyan"
          >
            your tridant account
          </a>
          .
        </p>
      )}
    </Card>
  );
}

function PlanSettings() {
  const router = useRouter();
  const { user, loading: authLoading } = useAuth();
  const { plan, loading, error, refresh } = usePlan();
  const linkResult = useLinkResult(
    '/settings/plan',
    () => {
      // a plan read before the link is stale. one not read yet comes after it,
      // and a second read beside it would race it to start the trial.
      if (plan) void refresh();
    },
    !authLoading && !!user,
  );

  useEffect(() => {
    if (authLoading) return;
    if (!user) router.push('/login');
  }, [user, authLoading, router]);

  if (authLoading || !user) return null;

  let body: ReactNode = null;
  if (plan) {
    if (plan.enforced) {
      body = (
        <div className="space-y-6">
          <LinkNotice result={linkResult} linkHref={LINK_TRIDANT_HREF} />
          <Section title="trial">
            <TrialCard plan={plan} />
          </Section>
          <Section title="owlette free">
            <FreeUsage free={plan.free} />
          </Section>
          <Section title="your sites">
            <Sites sites={plan.sites} />
          </Section>
          <Section title="prices">
            <Prices plan={plan} />
          </Section>
        </div>
      );
    }
  } else if (loading) {
    body = (
      <div className="flex justify-center py-12">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-label="loading" />
      </div>
    );
  } else {
    body = (
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-sm text-muted-foreground">{error ?? 'failed to load plan'}</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>
          try again
        </Button>
      </div>
    );
  }

  return (
    <PageCascade className="min-h-screen bg-background sm:pb-24">
      <PageHeader currentPage="plan" />
      <main className="relative z-10 mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-8">
        <div className="mb-6">
          <h1 className="flex items-center gap-2 text-2xl font-semibold text-foreground">
            <CreditCard className="h-5 w-5" aria-hidden />
            plan
          </h1>
          {plan &&
            (plan.enforced ? (
              <p className="mt-1 text-sm text-muted-foreground">
                each site has its own plan, and its owner pays for it. this is your account: your trial
                and the sites you own.
              </p>
            ) : (
              <p data-testid="plans-not-active" className="mt-1 text-sm text-muted-foreground">
                plans aren&apos;t active before {PRICING_FACTS.freeUntil}, so every feature is included.
              </p>
            ))}
        </div>
        {body}
      </main>
    </PageCascade>
  );
}

export default function PlanSettingsPage() {
  // useSearchParams needs a suspense boundary above it.
  return (
    <Suspense fallback={null}>
      <PlanSettings />
    </Suspense>
  );
}
