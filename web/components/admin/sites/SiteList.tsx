'use client';

import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Building2, Plus, Search, Settings } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { useCurrentSite } from '@/hooks/useCurrentSite';
import { createSite, type Site } from '@/hooks/useFirestore';
import { useMachinesBySite } from '@/hooks/useMachinesBySite';
import { useSiteOwnerEmail } from '@/hooks/useSiteOwnerEmail';
import { siteSettingsPath } from '@/lib/siteSettingsPath';
import { AdminPageHeader } from '@/components/admin/AdminPageHeader';
import { CompactButton } from '@/components/admin/CompactButton';
import { CreateSiteDialog } from '@/components/CreateSiteDialog';
import { IconButton } from '@/components/ui/icon-button';
import { CopySiteIdButton } from './CopySiteIdButton';
import { highlightMatch } from './highlightMatch';
import { SiteAccess, siteAccessHeading } from './SiteAccess';
import { SiteFilter, siteMatches } from './SiteFilter';
import { SiteMachinesCell, SiteMachinesSummary, type SiteMachinesState } from './SiteMachinesCell';

function SkeletonRows() {
  return (
    <ul aria-hidden="true" className="divide-y divide-border">
      {[0, 1, 2, 3].map((row) => (
        <li key={row} className="flex items-center gap-4 px-3 py-3.5 sm:px-4">
          <span className="flex-1 space-y-2">
            <span className="block h-3.5 w-1/3 rounded bg-muted motion-safe:animate-pulse" />
            <span className="block h-3 w-1/2 rounded bg-muted motion-safe:animate-pulse" />
          </span>
          <span className="h-3 w-10 rounded bg-muted motion-safe:animate-pulse" />
        </li>
      ))}
    </ul>
  );
}

// the header and every row share these columns from md up
const SITE_COLUMNS =
  'md:grid-cols-[minmax(0,2fr)_minmax(0,1.4fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1.6fr)_2rem] md:gap-x-4';

// one grid, two shapes, as the issue list. a phone: the name and the gear on the
// first line, then id · timezone · machines · role. md up: one row of columns, where the
// second line's box drops out (display: contents) so each of its cells takes a column
function SiteRow({
  site,
  current,
  query,
  access,
  machines,
  administered,
}: {
  site: Site;
  current: boolean;
  query: string;
  /** the caller's role on the site, or for a superadmin its owner */
  access: ReactNode;
  machines: SiteMachinesState;
  administered: boolean;
}) {
  return (
    <li className={`site-row-cv grid grid-cols-[minmax(0,1fr)_2rem] items-center gap-x-3 gap-y-1 px-3 py-2 sm:px-4 ${SITE_COLUMNS}`}>
      <div className="col-[1] row-[1] flex min-w-0 items-center gap-2">
        {/* the name goes where the gear goes, so an administered one is a link too. a filter's
            marks paint their own glyphs, cyan by night, which the cyan sweep would swallow, so
            under it they take the sweep's ink as the rest of the name does */}
        {administered ? (
          <Link
            href={siteSettingsPath(site.id)}
            className="hl-link hl-link-plain min-w-0 text-sm font-medium text-foreground max-md:wrap-anywhere md:truncate hover:[&_mark]:text-background focus-visible:[&_mark]:text-background"
          >
            {highlightMatch(site.name, query)}
          </Link>
        ) : (
          <span className="min-w-0 text-sm font-medium text-foreground max-md:wrap-anywhere md:truncate">
            {highlightMatch(site.name, query)}
          </span>
        )}
        {/* ink by day: cyan glyphs on a cyan tint miss aa, as with the match highlight */}
        {current && (
          <span className="shrink-0 rounded bg-accent-cyan/15 px-1.5 py-0.5 text-[10px] font-medium text-foreground dark:text-accent-cyan">
            current
          </span>
        )}
      </div>
      <div className="col-[1/3] row-[2] flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground md:contents">
        <CopySiteIdButton siteId={site.id} className="min-w-0 truncate md:col-[2] md:row-[1] md:justify-self-start">
          {highlightMatch(site.id, query)}
        </CopySiteIdButton>
        <span aria-hidden="true" className="md:hidden">·</span>
        <span className="min-w-0 truncate md:col-[3] md:row-[1]">{highlightMatch(site.timezone || 'UTC', query)}</span>
        {/* a phone has no card: the count and what is not online, and nothing when they did not load */}
        {machines !== 'failed' && (
          <>
            <span aria-hidden="true" className="md:hidden">·</span>
            <span className="md:hidden">
              <SiteMachinesSummary state={machines} />
            </span>
          </>
        )}
        <div className="hidden min-w-0 md:col-[4] md:row-[1] md:flex">
          <SiteMachinesCell siteName={site.name} state={machines} />
        </div>
        <span aria-hidden="true" className="md:hidden">·</span>
        <span className="min-w-0 md:col-[5] md:row-[1]">{access}</span>
      </div>
      {/* a row without a gear keeps the cell, so the columns line up */}
      <div className="col-[2] row-[1] flex justify-end md:col-[6]">
        {administered ? (
          <IconButton asChild label={`settings for ${site.name}`} variant="ghost" size="icon-sm">
            <Link href={siteSettingsPath(site.id)}>
              <Settings className="h-4 w-4" />
            </Link>
          </IconButton>
        ) : (
          <span aria-hidden="true" className="size-8" />
        )}
      </div>
    </li>
  );
}

/** admin panel → sites: the caller's sites (every site, for a superadmin), with a gear on each one they administer. */
export function SiteList() {
  const router = useRouter();
  const { isSuperadmin, isSiteAdmin } = useAuth();
  const { sites, sitesLoading, sitesError, currentSiteId } = useCurrentSite();
  const [filter, setFilter] = useState('');
  const [createOpen, setCreateOpen] = useState(false);
  const ownerEmail = useSiteOwnerEmail();

  const { machinesBySite, loading: machinesLoading, failed: machinesFailed } = useMachinesBySite(
    sites.map((s) => s.id),
  );
  const machinesFor = (siteId: string): SiteMachinesState => {
    const listed = machinesBySite?.get(siteId);
    if (listed) return listed;
    // null: the server found no access to the site's machines
    if (listed === null) return 'failed';
    if (machinesBySite === null) return machinesFailed ? 'failed' : 'loading';
    // a site the last answer did not hold, as when it joined the list since
    return machinesLoading ? 'loading' : 'failed';
  };

  // the filter shows only with two or more sites, so a hidden one never narrows the list
  const query = sites.length > 1 ? filter.trim() : '';

  const shownSites = useMemo(() => {
    const matched = !query ? sites : sites.filter((s) => siteMatches(s, query, ownerEmail(s)));
    return [...matched].sort((a, b) => {
      if (a.id === currentSiteId) return -1;
      if (b.id === currentSiteId) return 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
  }, [sites, query, ownerEmail, currentSiteId]);

  return (
    <div className="p-4 sm:p-6 md:p-8">
      <div className="max-w-screen-2xl mx-auto">
        <AdminPageHeader
          className="mb-4 md:mb-6 md:flex-wrap md:gap-x-6 md:gap-y-4"
          title="sites"
          description="the sites you belong to. a site's name or gear opens its settings."
          actions={<CompactButton icon={Plus} label="new site" onClick={() => setCreateOpen(true)} />}
          toolbar={sites.length > 1 && <SiteFilter value={filter} onChange={setFilter} />}
        />

        {sitesError && (
          <div role="alert" className="mb-4 bg-danger-surface border border-danger-border rounded-lg p-4 text-danger">
            {sitesError}
          </div>
        )}

        {query && (
          <p className="mb-2 text-xs text-muted-foreground">
            showing {shownSites.length} of {sites.length} sites
          </p>
        )}

        {/* an error with no sites is not "no sites yet": that would read as an empty account */}
        {(sitesLoading || sites.length > 0 || !sitesError) && (
          <div className="overflow-hidden rounded-xl border border-border bg-card" aria-busy={sitesLoading}>
            {sitesLoading ? (
              <>
                <span className="sr-only">loading sites</span>
                <SkeletonRows />
              </>
            ) : sites.length === 0 ? (
              <div className="flex flex-col items-center px-4 py-12 text-center">
                <Building2 className="mb-3 size-8 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm font-medium text-foreground">no sites yet</p>
                <p className="mt-1 text-sm text-muted-foreground">create one with new site.</p>
              </div>
            ) : shownSites.length === 0 ? (
              <div className="flex flex-col items-center px-4 py-12 text-center">
                <Search className="mb-3 size-8 text-muted-foreground" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">no sites match “{query}”</p>
              </div>
            ) : (
              <>
                {/* a phone stacks each row's cells, so the header is md up only */}
                <div
                  aria-hidden="true"
                  className={`hidden border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground sm:px-4 md:grid ${SITE_COLUMNS}`}
                >
                  <span>site</span>
                  <span>id</span>
                  <span>timezone</span>
                  <span>machines</span>
                  <span>{siteAccessHeading(isSuperadmin)}</span>
                </div>
                <ul aria-label="sites" className="divide-y divide-border">
                  {shownSites.map((site) => (
                    <SiteRow
                      key={site.id}
                      site={site}
                      current={site.id === currentSiteId}
                      query={query}
                      access={<SiteAccess site={site} ownerEmail={ownerEmail(site)} query={query} />}
                      machines={machinesFor(site.id)}
                      administered={isSiteAdmin(site.id)}
                    />
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        <CreateSiteDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          onCreateSite={createSite}
          onSiteCreated={(id) => router.push(siteSettingsPath(id))}
        />
      </div>
    </div>
  );
}
