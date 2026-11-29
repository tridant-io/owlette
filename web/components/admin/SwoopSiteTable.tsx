'use client';

import { useAuth } from '@/contexts/AuthContext';
import type { Site } from '@/hooks/useFirestore';
import { useSiteOwnerEmail } from '@/hooks/useSiteOwnerEmail';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { highlightMatch } from '@/components/admin/sites/highlightMatch';
import { SiteAccess, siteAccessHeading } from '@/components/admin/sites/SiteAccess';
import { siteMatches } from '@/components/admin/sites/SiteFilter';
import { SwoopSwitch } from '@/components/admin/sites/SiteSwitches';
import { MemberLockRowHint } from '@/components/MemberLock';

/**
 * admin panel → swoop: a row per site, led by its swoop switch, then the site and
 * its owner (its role, for anyone but a superadmin) as admin panel → sites shows
 * it. the page hands it the sites whose switch the caller may change and the
 * header filter's query, which it narrows them by, as the sites list does.
 */
export function SwoopSiteTable({ sites, loading, query }: { sites: Site[]; loading: boolean; query: string }) {
  const { isSuperadmin } = useAuth();
  const ownerEmail = useSiteOwnerEmail();
  const shown = query ? sites.filter((site) => siteMatches(site, query, ownerEmail(site))) : sites;

  return (
    <>
      {query && (
        <p className="mb-2 text-xs text-muted-foreground">
          showing {shown.length} of {sites.length} sites
        </p>
      )}
      <Card className="bg-card border-border py-3 md:py-6">
        <CardContent className="px-3 sm:px-6">
          {loading ? (
            <div className="text-center py-8 text-muted-foreground">loading sites...</div>
          ) : sites.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">no sites you own or administer</div>
          ) : shown.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground">no sites match “{query}”</div>
          ) : (
            // below md each site stacks, as the sites list's row does: the switch and
            // the name, then the owner on a line of its own
            <Table className="block md:table">
              <TableHeader className="hidden md:table-header-group">
                <TableRow className="border-border hover:bg-card">
                  {/* the switch leads its row, right beside the site it is for, as SwitchRow does */}
                  <TableHead className="w-px text-foreground">swoop</TableHead>
                  <TableHead className="text-foreground">site</TableHead>
                  <TableHead className="text-foreground">{siteAccessHeading(isSuperadmin)}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className="block md:table-row-group">
                {shown.map((site) => (
                  <TableRow
                    key={site.id}
                    className="flex flex-wrap items-center md:table-row border-border hover:bg-muted/50"
                  >
                    <TableCell>
                      <SwoopSwitch siteId={site.id} siteName={site.name} />
                    </TableCell>
                    <TableCell className="flex-1 min-w-0 text-foreground whitespace-normal wrap-anywhere">
                      {highlightMatch(site.name, query)}
                      <MemberLockRowHint siteId={site.id} />
                    </TableCell>
                    {/* a long email truncates rather than widening the row */}
                    <TableCell className="basis-full min-w-0 pt-0 md:pt-2 text-xs text-muted-foreground">
                      <div className="min-w-0 md:max-w-xs">
                        <SiteAccess site={site} ownerEmail={ownerEmail(site)} query={query} />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </>
  );
}
