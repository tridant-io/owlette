// The landing hero headline rotates per page load. This list is the single source of
// truth for the rendered <h1> AND the e2e specs — a spec with its own copy would silently
// stop covering phrases added here.
//
// House style: lowercase, short enough for at most two lines at the hero's 72px ceiling
// (~28 chars/line), and each must read as a promise above the fixed subhead.

export const HERO_HEADLINES = [
  'never miss a beat',
  'always watching',
  'never blink',
  'eyes on everything',
  'no blind spots',
  "it doesn't sleep",
  'awake at 3am',
  'the night shift',
  'always the first to know',
] as const;

export type HeroHeadline = (typeof HERO_HEADLINES)[number];

/**
 * Pick a headline at random.
 *
 * Pick once per request in the page server component.
 */
export function pickHeroHeadline(): HeroHeadline {
  return HERO_HEADLINES[Math.floor(Math.random() * HERO_HEADLINES.length)];
}
