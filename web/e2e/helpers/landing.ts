import { HERO_HEADLINES } from '@/lib/heroHeadlines';

/**
 * The landing hero picks a headline per request, so specs match the union of
 * HERO_HEADLINES rather than one phrase. Built from the app's own list, not a
 * hand-copied one, so edits to lib/heroHeadlines.ts stay covered automatically.
 */
export const HERO_HEADLINE = new RegExp(
  HERO_HEADLINES.map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'i',
);

/** The subhead is fixed — it's what grounds whichever headline was rolled. */
export const HERO_SUBHEADLINE = /provision, monitor, diagnose and take control of your machines remotely\s*— all from one dashboard/i;
