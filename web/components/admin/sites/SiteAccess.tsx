'use client';

import { User } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import type { Site } from '@/hooks/useFirestore';
import { highlightMatch } from './highlightMatch';
import { accessLabel } from './MachineAccessField';

/** the access column's heading: a superadmin's role would read owner on every row, so they get the owner. */
export function siteAccessHeading(isSuperadmin: boolean): string {
  return isSuperadmin ? 'owner' : 'your role';
}

/**
 * a site row's access column, on admin panel → sites and → swoop: the caller's
 * role on the site, or for a superadmin its owner, whose email
 * (`useSiteOwnerEmail`) carries the filter's match.
 */
export function SiteAccess({ site, ownerEmail, query }: { site: Site; ownerEmail: string; query: string }) {
  const { user, isSuperadmin, isSiteAdmin, isSiteOwner, machineScope, siteRole } = useAuth();

  if (!isSuperadmin) {
    // isSiteAdmin means the whole site, so a scoped admin would read "member": the row's own role says admin
    const scope = machineScope(site.id);
    if (scope !== null) return `${siteRole(site.id) ?? 'member'} · ${accessLabel(scope)}`;
    return isSiteOwner(site.id) ? 'owner' : isSiteAdmin(site.id) ? 'admin' : 'member';
  }
  if (!site.owner) {
    return (
      <span className="text-muted-foreground/80" title="no owner recorded">
        <span aria-hidden="true">—</span>
        <span className="sr-only">no owner recorded</span>
      </span>
    );
  }
  if (site.owner === user?.uid) return 'you';
  return (
    // full-strength amber by day: at 80% it misses aa on a light row
    <span className="flex min-w-0 items-center gap-1 text-warning dark:text-warning/80" title={ownerEmail}>
      <User className="h-3 w-3 shrink-0" />
      <span className="truncate">{highlightMatch(ownerEmail, query)}</span>
    </span>
  );
}
