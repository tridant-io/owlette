/**
 * `GET /api/sites/{siteId}/machines/{machineId}/displays/modes`: what each
 * connected display supports (hoot's `get_display_modes`).
 *
 * `PUT /api/sites/{siteId}/machines/{machineId}/displays/modes`: body
 * `{ displays: [{ display_id, width?, height?, refresh_hz?, scale_pct? }] }`,
 * set as one change the machine checks and puts back by itself when it did not
 * take (hoot's `set_display_modes`). idempotency-key required.
 */

import { authorizedSiteHandler } from '@/lib/authorizedHandler.server';
import { withRateLimit } from '@/lib/withRateLimit';
import { displayGate, displayRoute, type DisplayRouteParams } from '../_helpers';

// the wait for the machine is 45 s; vercel's failover origin needs it said
export const maxDuration = 60;

export const GET = withRateLimit(
  authorizedSiteHandler<DisplayRouteParams>(displayGate('GET'))(displayRoute('get_display_modes', 'GET', 'displays/modes')),
  { strategy: 'api', identifier: 'ip' },
);

export const PUT = withRateLimit(
  authorizedSiteHandler<DisplayRouteParams>(displayGate('PUT'))(displayRoute('set_display_modes', 'PUT', 'displays/modes')),
  { strategy: 'api', identifier: 'ip' },
);
