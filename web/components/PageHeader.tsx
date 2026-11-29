'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { UserAvatar } from '@/components/UserAvatar';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/ui/icon-button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { ArrowRight, ChevronDown, Settings, LogOut, Shield, Crown, LayoutDashboard, Zap, Rocket, FolderSync, ScrollText, CircleHelp, Bug, BookOpen, Menu, X, CreditCard, SlidersHorizontal, Plus } from 'lucide-react';
import { MENU_SURFACE, SiteSwitcherList, filterClaimsEscape, siteFilterHostProps } from '@/components/SiteSwitcherList';
import { getUserShortName } from '@/lib/userUtils';
import { siteSettingsPath } from '@/lib/siteSettingsPath';
import { OwletteEyeIcon } from '@/components/landing/OwletteEye';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { HootIcon } from '@/components/icons/HootIcon';
import { VerifyEmailBanner } from '@/components/VerifyEmailBanner';
import { ServerAnsweringBanner } from '@/components/ServerAnsweringBanner';
import { TrialBanner, planBannerKind } from '@/components/plan/TrialBanner';
import { MemberLockBanner } from '@/components/MemberLock';
import { usePlan } from '@/hooks/usePlan';
import { createSite } from '@/hooks/useFirestore';
import { useSiteMachineCounts } from '@/hooks/useSiteMachineCounts';

// out of the first bundle of every page the header is on: few people are offered "new site".
const CreateSiteDialog = dynamic(
  () => import('@/components/CreateSiteDialog').then((m) => ({ default: m.CreateSiteDialog })),
  { ssr: false, loading: () => null },
);

/** between the breadcrumb's parts: a straight rule, not a slash glyph. */
const CRUMB_DIVIDER = <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-muted-foreground/60" />;

const FEEDBACK_LABELS = [
  'submit issue',
  'share feedback',
  'tell us how terrible we\'re doing',
  'yell into the void',
  'file a complaint',
  'it\'s not you, it\'s us',
  'we can take it',
];

interface NavItem {
  name: string;
  href: string;
  icon: React.ElementType;
  description: string;
  /** spans the site, so hidden where the caller is limited to some machines. */
  wholeSiteOnly?: boolean;
}

/**
 * Primary page navigation. Rendered twice — by the desktop page-switcher
 * dropdown and by the mobile drawer — so the two can never drift apart.
 */
const NAV_ITEMS: readonly NavItem[] = [
  {
    name: 'dashboard',
    href: '/dashboard',
    icon: LayoutDashboard,
    description: 'monitor machines and manage processes',
  },
  {
    name: 'hoot',
    href: '/hoot',
    icon: HootIcon,
    description: 'ask hoot about your machines',
  },
  {
    name: 'talons',
    href: '/talons',
    icon: Zap,
    description: 'watch schedules, events, and screens — then act',
    wholeSiteOnly: true,
  },
  {
    name: 'roost',
    href: '/roosts',
    icon: FolderSync,
    description: 'sync project files to your machines',
    wholeSiteOnly: true,
  },
  {
    name: 'deploy',
    href: '/deployments',
    icon: Rocket,
    description: 'install software across machines',
    wholeSiteOnly: true,
  },
  {
    name: 'logs',
    href: '/logs',
    icon: ScrollText,
    description: 'monitor events and system activities',
  },
];

/** Icon shown beside the current page name, keyed by the lowercased page label. */
const PAGE_ICONS: Record<string, React.ElementType> = Object.fromEntries(
  NAV_ITEMS.map((item) => [item.name, item.icon]),
);

interface Site {
  id: string;
  name: string;
}

interface PageHeaderProps {
  currentPage: 'Dashboard' | 'Deploy' | 'Roost' | 'Logs' | 'Hoot' | 'Talons' | 'API Keys' | 'Webhooks' | 'dashboard' | 'deploy' | 'roost' | 'logs' | 'hoot' | 'talons' | 'api keys' | 'webhooks' | 'plan';
  sites?: Site[];
  currentSiteId?: string;
  onSiteChange?: (siteId: string) => void;
  actionButton?: React.ReactNode;
  onAccountSettings?: () => void;
  disableNav?: boolean;
}

export function PageHeader({
  currentPage,
  sites = [],
  currentSiteId,
  onSiteChange,
  actionButton,
  onAccountSettings,
  disableNav,
}: PageHeaderProps) {
  const router = useRouter();
  const { user, signOut, isSuperadmin, administersAnySite, isSiteAdmin, machineScope } = useAuth();
  const { plan } = usePlan();
  const [reportBugOpen, setReportBugOpen] = useState(false);
  const [createSiteOpen, setCreateSiteOpen] = useState(false);
  const [feedbackLabel, setFeedbackLabel] = useState('submit issue');
  const [feedbackFading, setFeedbackFading] = useState(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState(false);
  const [openMenuCount, setOpenMenuCount] = useState(0);
  const [navDrawerOpen, setNavDrawerOpen] = useState(false);
  const [drawerSitesOpen, setDrawerSitesOpen] = useState(false);
  const [siteMenuOpen, setSiteMenuOpen] = useState(false);
  const feedbackIndex = useRef(0);
  const drawerRef = useRef<HTMLDivElement>(null);
  const drawerTriggerRef = useRef<HTMLButtonElement>(null);

  const handleMenuOpenChange = (open: boolean) => {
    setOpenMenuCount((n) => Math.max(0, open ? n + 1 : n - 1));
  };

  // Drawer dismissal: Escape, plus crossing up into the `md` breakpoint. The
  // drawer is `md:hidden`, so without the media listener a drawer left open on
  // a resized-wide window would silently reappear on the way back down.
  useEffect(() => {
    if (!navDrawerOpen) return;
    const drawer = drawerRef.current;
    const trigger = drawerTriggerRef.current;
    const focusables = () =>
      Array.from(drawer?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled)') ?? []);
    // a modal drawer: focus starts inside it and tab wraps there.
    focusables()[0]?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // the site filter spends the first escape on its text
        if (filterClaimsEscape(e)) return;
        // claimed, so a panel underneath that closes on escape stays open.
        e.preventDefault();
        setNavDrawerOpen(false);
        return;
      }
      if (e.key !== 'Tab') return;
      const items = focusables();
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (!drawer?.contains(active) || active === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    };
    const mq = window.matchMedia('(min-width: 768px)');
    const onBreakpointChange = (e: MediaQueryListEvent) => {
      if (e.matches) setNavDrawerOpen(false);
    };
    // capture: window bubble listeners registered before the drawer opened
    // would otherwise see the escape before it is claimed.
    window.addEventListener('keydown', onKeyDown, true);
    mq.addEventListener('change', onBreakpointChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      mq.removeEventListener('change', onBreakpointChange);
      // back where the drawer was opened from. a dialog opened from inside the
      // drawer takes focus after this, in its own mount effect.
      trigger?.focus();
    };
  }, [navDrawerOpen]);

  // the help menu's feedback label rotates while the menu is open
  useEffect(() => {
    if (!helpMenuOpen) return;
    feedbackIndex.current = Math.floor(Math.random() * FEEDBACK_LABELS.length);
    setFeedbackLabel(FEEDBACK_LABELS[feedbackIndex.current]);

    const interval = setInterval(() => {
      setFeedbackFading(true);
      setTimeout(() => {
        feedbackIndex.current = (feedbackIndex.current + 1) % FEEDBACK_LABELS.length;
        setFeedbackLabel(FEEDBACK_LABELS[feedbackIndex.current]);
        setFeedbackFading(false);
      }, 300);
    }, 4000);

    return () => clearInterval(interval);
  }, [helpMenuOpen]);

  const currentSiteName = sites.find(s => s.id === currentSiteId)?.name ?? 'select site';
  // Non-null only when there is actually a site to switch to. Holds the narrowed
  // callback so bar and drawer can call it without re-testing the same conditions.
  const selectSite = sites.length > 0 && currentSiteId && onSiteChange ? onSiteChange : null;
  const showSiteEntries = !disableNav && !!user;
  const siteSettingsHref = showSiteEntries && currentSiteId && isSiteAdmin(currentSiteId) ? siteSettingsPath(currentSiteId) : null;
  const canManageSites = showSiteEntries && (isSuperadmin || administersAnySite);
  // "new site" is for people who administer nothing; everyone else creates
  // from admin panel → sites.
  const canCreateSite = showSiteEntries && !isSuperadmin && !administersAnySite;
  // one list for the switcher and the drawer, so the two offer the same entries.
  const siteEntries = [
    siteSettingsHref ? { label: 'site settings', icon: SlidersHorizontal, onSelect: () => router.push(siteSettingsHref) } : null,
    canManageSites ? { label: 'manage sites', icon: Settings, onSelect: () => router.push('/admin/sites') } : null,
    canCreateSite ? { label: 'new site', icon: Plus, onSelect: () => setCreateSiteOpen(true) } : null,
  ].filter((entry) => entry !== null);
  const machineCounts = useSiteMachineCounts(
    sites.map((s) => s.id),
    machineScope,
    !!selectSite && (siteMenuOpen || (navDrawerOpen && drawerSitesOpen)),
  );
  const scopedHere = !!currentSiteId && machineScope(currentSiteId) !== null;
  const navItems = NAV_ITEMS.filter((item) => !(scopedHere && item.wholeSiteOnly));
  const PageIcon = PAGE_ICONS[currentPage.toLowerCase()];

  // the scrim mounts with the first open menu and goes once its fade-out ends:
  // a full-viewport backdrop blur costs a compositing pass while it exists,
  // even at opacity 0.
  const menuOpen = openMenuCount > 0;
  const [scrimMounted, setScrimMounted] = useState(false);
  if (menuOpen && !scrimMounted) setScrimMounted(true);

  return (
    <>
    <header className="border-b border-border bg-background">
      <div className="mx-auto flex h-14 max-w-screen-2xl items-center justify-between px-2 md:px-3">
        <nav className="flex items-center gap-1.5 min-w-0">
          <div className="flex items-center gap-1.5 flex-shrink-0 mr-1">
            <OwletteEyeIcon size={24} className="translate-y-[1px]" />
            <span className="text-base font-semibold text-foreground hidden md:block translate-y-[1px]">owlette</span>
          </div>

          {/* Below `md` the breadcrumb switchers can't fit beside the avatar and
              action buttons, so they collapse into the drawer this opens. */}
          {!disableNav && (
            <IconButton
              ref={drawerTriggerRef}
              variant="ghost"
              size="icon-sm"
              label="menu"
              tooltip={false}
              aria-expanded={navDrawerOpen}
              onClick={() => {
                setDrawerSitesOpen(false);
                setNavDrawerOpen(true);
              }}
              className="md:hidden"
            >
              <Menu className="size-5 text-muted-foreground" />
            </IconButton>
          )}

          {/* the site stays in view below `md`, where its switcher lives in the
              drawer: which fleet the page shows should never be a guess. */}
          {!disableNav && selectSite && (
            <span data-testid="mobile-current-site" className="md:hidden min-w-0 truncate text-sm text-muted-foreground">
              {currentSiteName}
            </span>
          )}

          {/* Breadcrumb: Site > Page — desktop only (mobile uses the drawer) */}
          <div className="hidden md:flex items-center gap-1.5 min-w-0">
            {selectSite && (
              <>
                {CRUMB_DIVIDER}
                <DropdownMenu onOpenChange={(open) => { setSiteMenuOpen(open); handleMenuOpenChange(open); }}>
                  <DropdownMenuTrigger asChild>
                    {/* shrink, not the button's shrink-0: a long site name truncates on a narrow header.
                        lit (hovered, focused or open), the quiet name takes the full tone */}
                    <Button
                      variant="ghost"
                      data-testid="site-switcher-trigger"
                      className="h-auto max-w-[200px] shrink gap-1 truncate px-1.5 py-1 font-normal text-muted-foreground hover:text-foreground focus-visible:text-foreground aria-expanded:text-foreground has-[>svg]:px-1.5 md:max-w-[320px]"
                    >
                      <span className="truncate">{currentSiteName}</span>
                      <ChevronDown className="size-3.5 flex-shrink-0 opacity-60" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className={`${MENU_SURFACE} w-64`} {...siteFilterHostProps}>
                    <SiteSwitcherList surface="menu" sites={sites} currentSiteId={currentSiteId} onPick={selectSite} counts={machineCounts} />
                    {siteEntries.length > 0 && <DropdownMenuSeparator className="bg-border" />}
                    {siteEntries.map(({ label, icon: EntryIcon, onSelect }) => (
                      <DropdownMenuItem
                        key={label}
                        onClick={onSelect}
                        className="text-muted-foreground focus:text-foreground cursor-pointer"
                      >
                        <EntryIcon className="mr-2 h-4 w-4" />
                        {label}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            )}

            {CRUMB_DIVIDER}

            {disableNav ? (
              <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground px-1.5 py-1">
                {PageIcon ? <PageIcon className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground translate-y-[0.5px]" /> : null}
                <span className="lowercase">{currentPage}</span>
              </span>
            ) : (
            <DropdownMenu onOpenChange={handleMenuOpenChange}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  className="h-auto gap-1.5 px-1.5 py-1 text-foreground hover:text-foreground has-[>svg]:px-1.5"
                >
                  {PageIcon ? <PageIcon className="size-3.5 flex-shrink-0 text-muted-foreground translate-y-[0.5px]" /> : null}
                  <span className="lowercase">{currentPage}</span>
                  <ChevronDown className="size-3.5 flex-shrink-0 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className={`${MENU_SURFACE} w-72`}>
                {navItems.map((item) => {
                  const ItemIcon = item.icon;
                  return (
                    <DropdownMenuItem
                      key={item.href}
                      onClick={() => router.push(item.href)}
                      className="group text-foreground focus:text-foreground cursor-pointer py-3 px-3 flex items-start gap-3"
                    >
                      <ItemIcon className="h-4 w-4 mt-0.5 flex-shrink-0 text-muted-foreground" />
                      <div className="flex flex-col gap-0.5">
                        <span className="font-medium">{item.name}</span>
                        {/* muted misses aa on the swept row in dark, so the marked row's
                            line takes the stronger tone, as the site switcher's id does */}
                        <span className="text-xs text-muted-foreground font-normal group-data-[highlighted]:text-accent-foreground/80">
                          {item.description}
                        </span>
                      </div>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            )}
          </div>
        </nav>

        <div className="flex items-center gap-1 md:gap-2 flex-shrink-0">
          {actionButton}

          {!disableNav && (
            <DropdownMenu onOpenChange={(open) => { setHelpMenuOpen(open); handleMenuOpenChange(open); }}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label="help">
                  <CircleHelp className="size-4 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={`w-56 ${MENU_SURFACE}`}>
                <DropdownMenuItem asChild className="text-foreground focus:text-foreground cursor-pointer">
                  <Link href="/docs">
                    <BookOpen className="mr-2 h-4 w-4" />
                    docs
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => setReportBugOpen(true)}
                  className="text-foreground focus:text-foreground cursor-pointer"
                >
                  <Bug className="mr-2 h-4 w-4 flex-shrink-0" />
                  <span className="transition-opacity duration-300" style={{ opacity: feedbackFading ? 0 : 1 }}>
                    {feedbackLabel}
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}

          {disableNav ? (
            /* Demo mode: show sign in + get started instead of user menu,
               styled as the landing header's pair */
            <div className="flex items-center gap-1.5">
              <Button asChild variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground px-2">
                <Link href="/login">sign in</Link>
              </Button>
              <Button asChild size="sm" className="group text-background font-medium">
                <Link href="/register">
                  get started
                  <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                </Link>
              </Button>
            </div>
          ) : (
          <DropdownMenu onOpenChange={handleMenuOpenChange}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                data-testid="user-menu-trigger"
                className="h-auto gap-2 px-2 py-1.5 font-normal has-[>svg]:px-2"
              >
                <UserAvatar user={user} size="sm" />
                {user?.displayName && (
                  <span className="text-sm text-foreground hidden lg:block">{getUserShortName(user)}</span>
                )}
                {/* Visible reminder when the signed-in user has platform god-mode,
                    so destructive cross-site actions don't catch them off guard. */}
                {isSuperadmin && (
                  <span
                    className="hidden sm:inline-flex items-center rounded-full bg-danger-solid/15 border border-danger-solid/40 text-danger text-[10px] font-medium tracking-wide px-1.5 py-0.5 leading-none overflow-hidden group/superadmin"
                    aria-label="signed in as superadmin"
                  >
                    <Crown className="size-2.5 shrink-0" />
                    <span className="max-w-0 group-hover/superadmin:max-w-20 group-hover/superadmin:ml-1 overflow-hidden whitespace-nowrap transition-all duration-200 ease-out">
                      superadmin
                    </span>
                  </span>
                )}
                <ChevronDown className="size-3.5 text-muted-foreground hidden sm:block" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={`w-56 ${MENU_SURFACE}`}>
              <div className="px-3 py-2.5">
                {user?.displayName && (
                  <p className="text-sm font-medium text-foreground">{user.displayName}</p>
                )}
                <p className="text-xs text-muted-foreground truncate mt-0.5">{user?.email}</p>
              </div>
              <DropdownMenuSeparator className="bg-border" />
              {/* site admins land on their sites, superadmins on installers. the
                  test is site standing, not the global role, which grants nothing.
                  the back button's `owlette_pre_admin_path` is written by
                  LazyAuthProvider on every non-admin route, so it is already
                  correct for both roles without anything set here. */}
              {(isSuperadmin || administersAnySite) && (
                <DropdownMenuItem
                  onClick={() => router.push(isSuperadmin ? '/admin/installers' : '/admin/sites')}
                  className="text-foreground focus:text-foreground cursor-pointer"
                >
                  <Shield className="mr-2 h-4 w-4" />
                  admin panel
                </DropdownMenuItem>
              )}
              {onAccountSettings && (
                <DropdownMenuItem
                  onClick={onAccountSettings}
                  className="text-foreground focus:text-foreground cursor-pointer"
                >
                  <Settings className="mr-2 h-4 w-4" />
                  account settings
                </DropdownMenuItem>
              )}
              {plan?.enforced && (
                <DropdownMenuItem
                  onClick={() => router.push('/settings/plan')}
                  className="text-foreground focus:text-foreground cursor-pointer"
                >
                  <CreditCard className="mr-2 h-4 w-4" />
                  plan
                </DropdownMenuItem>
              )}
              <DropdownMenuItem
                onClick={async () => {
                  await signOut();
                  router.push('/');
                }}
                className="text-foreground focus:text-foreground cursor-pointer"
              >
                <LogOut className="mr-2 h-4 w-4" />
                sign out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          )}
        </div>
      </div>
    </header>
    <ServerAnsweringBanner />
    {/* the plan banner's unverified state is the same prompt with its reason, so it stands alone. once
        dismissed, TrialBanner itself puts VerifyEmailBanner back. */}
    {planBannerKind(plan) !== 'unverified' && <VerifyEmailBanner />}
    {/* owlette free is a site's plan, so it shows only on a page about one site; the demo's site has none */}
    <TrialBanner siteId={disableNav ? undefined : currentSiteId} />
    <MemberLockBanner siteId={disableNav ? undefined : currentSiteId} />

    {/* Mobile nav drawer — carries the site + page switchers that the `md`
        bar shows inline. Plain fixed positioning rather
        than a Radix sheet: a portalled surface escapes `md:hidden` and would
        need JS breakpoint gating to stay off the desktop viewport. Rendered
        only while open, and force-closed on the way up past `md` (see the
        effect above), so at >=768px this subtree does not exist. */}
    {navDrawerOpen && (
      <div ref={drawerRef} role="dialog" aria-modal="true" aria-label="menu" className="fixed inset-0 z-50 md:hidden">
        <div
          aria-hidden
          className="absolute inset-0 bg-black/50"
          onClick={() => setNavDrawerOpen(false)}
        />
        <nav
          aria-label="site and page navigation"
          className={`absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col overflow-y-auto border-r ${MENU_SURFACE} animate-in slide-in-from-left duration-200`}
        >
          <div className="flex h-14 flex-shrink-0 items-center justify-between border-b border-border px-4">
            <div className="flex items-center gap-1.5">
              <OwletteEyeIcon size={24} className="translate-y-[1px]" />
              <span className="text-base font-semibold text-foreground translate-y-[1px]">owlette</span>
            </div>
            <IconButton
              variant="ghost"
              size="icon-sm"
              label="close menu"
              tooltip={false}
              onClick={() => setNavDrawerOpen(false)}
            >
              <X className="size-4 text-muted-foreground" />
            </IconButton>
          </div>

          {selectSite && (
            <div className="border-b border-border py-2">
              {/* closed on every open: a long site list pushed the pages out of view */}
              <Collapsible open={drawerSitesOpen} onOpenChange={setDrawerSitesOpen}>
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    data-testid="drawer-site-toggle"
                    className="btn-sweep flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm cursor-pointer"
                  >
                    <span className="text-xs text-muted-foreground">site</span>
                    <span className="min-w-0 flex-1 truncate text-foreground">{currentSiteName}</span>
                    <ChevronDown
                      className={`h-4 w-4 flex-shrink-0 text-muted-foreground transition-transform ${drawerSitesOpen ? 'rotate-180' : ''}`}
                    />
                  </button>
                </CollapsibleTrigger>
                {/* room above and below the list for the first and last rows' outlines, without
                    moving them. none at the sides: the rows run edge to edge like the rest of the
                    drawer, whose scroll box clips their sides anyway */}
                <CollapsibleContent className="-my-1 overflow-hidden py-1 data-[state=open]:animate-collapsible-down data-[state=closed]:animate-collapsible-up">
                  <SiteSwitcherList
                    surface="drawer"
                    sites={sites}
                    currentSiteId={currentSiteId}
                    onPick={(siteId) => {
                      selectSite(siteId);
                      setNavDrawerOpen(false);
                    }}
                    counts={machineCounts}
                  />
                </CollapsibleContent>
              </Collapsible>
              {siteEntries.map(({ label, icon: EntryIcon, onSelect }) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    setNavDrawerOpen(false);
                    onSelect();
                  }}
                  className="btn-sweep flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-muted-foreground hover:text-foreground focus-visible:text-foreground cursor-pointer"
                >
                  <EntryIcon className="h-4 w-4 flex-shrink-0" />
                  {label}
                </button>
              ))}
            </div>
          )}

          <div className="py-2">
            <p className="px-4 py-1.5 text-xs text-muted-foreground">go to</p>
            {navItems.map((item) => {
              const ItemIcon = item.icon;
              const isCurrent = item.name === currentPage.toLowerCase();
              return (
                <button
                  key={item.href}
                  type="button"
                  aria-current={isCurrent ? 'page' : undefined}
                  onClick={() => {
                    router.push(item.href);
                    setNavDrawerOpen(false);
                  }}
                  // a row sweeps like the page menu's. the current page doesn't: under the
                  // sweep its cyan label drops below aa on the light tint
                  className={`flex w-full items-start gap-3 px-4 py-2.5 text-left transition-colors cursor-pointer ${
                    isCurrent ? 'bg-accent-cyan/10 text-accent-cyan' : 'btn-sweep group text-foreground'
                  }`}
                >
                  <ItemIcon className={`h-4 w-4 mt-0.5 flex-shrink-0 ${isCurrent ? 'text-accent-cyan' : 'text-muted-foreground'}`} />
                  <span className="flex flex-col gap-0.5">
                    <span className="text-sm font-medium">{item.name}</span>
                    {/* muted misses aa on the swept row in dark, so a swept row's line takes the
                        stronger tone, as the page menu's does */}
                    <span className="text-xs text-muted-foreground font-normal group-hover:text-accent-foreground/80 group-focus-visible:text-accent-foreground/80">
                      {item.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    )}

    {/* the light under the header: a cool lift at night, a desk lamp's warm pool by day */}
    <div className="pointer-events-none absolute inset-x-0 top-14 h-48 z-0" style={{ background: 'var(--header-glow)' }} />
    {/* Scrim: subtle blur + dim of page content when a nav dropdown is open */}
    {scrimMounted && (
      <div
        aria-hidden
        onTransitionEnd={() => {
          if (!menuOpen) setScrimMounted(false);
        }}
        className={`pointer-events-none fixed inset-x-0 top-14 bottom-0 z-40 backdrop-blur-[2px] bg-black/10 transition-opacity duration-150 ${menuOpen ? 'opacity-100 animate-in fade-in-0' : 'opacity-0'}`}
      />
    )}
    <ReportBugDialog open={reportBugOpen} onOpenChange={setReportBugOpen} />
    <CreateSiteDialog
      open={createSiteOpen}
      onOpenChange={setCreateSiteOpen}
      onCreateSite={createSite}
      onSiteCreated={(id) => onSiteChange?.(id)}
    />
    </>
  );
}
