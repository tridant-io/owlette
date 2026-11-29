'use client';

import { useCallback, useMemo } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import type { Site } from '@/hooks/useFirestore';
import { useUserManagement } from '@/hooks/useUserManagement';

/**
 * a site's owner as the admin panel's site rows show a superadmin: their email,
 * else their uid. '' for anyone else, and for a site with no owner recorded.
 *
 * the owner comes from the legacy `sites/{id}.owner` field: a member-row read for
 * every row would cost more than the column is worth.
 */
export function useSiteOwnerEmail(): (site: Site) => string {
  const { isSuperadmin } = useAuth();
  const { users } = useUserManagement(isSuperadmin);
  const emailByUid = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of users) {
      if (u.uid && u.email) map.set(u.uid, u.email);
    }
    return map;
  }, [users]);

  return useCallback(
    (site: Site) => (isSuperadmin && site.owner ? emailByUid.get(site.owner) || site.owner : ''),
    [isSuperadmin, emailByUid],
  );
}
