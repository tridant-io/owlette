/**
 * `GET /api/sites/{siteId}/machines/{machineId}/displays`
 *
 * every display the machine has connected and how each is set now: hoot's
 * `get_display_layout`, asked of the machine, without needing hoot.
 */

import { authorizedSiteHandler } from '@/lib/authorizedHandler.server';
import { withRateLimit } from '@/lib/withRateLimit';
import { displayGate, displayRoute, type DisplayRouteParams } from './_helpers';

// the wait for the machine is 45 s; vercel's failover origin needs it said
export const maxDuration = 60;

export const GET = withRateLimit(
  authorizedSiteHandler<DisplayRouteParams>(displayGate('GET'))(displayRoute('get_display_layout', 'GET', 'displays')),
  { strategy: 'api', identifier: 'ip' },
);
