/**
 * Process-name helpers shared by the dashboard.
 */

import { PROCESS_FIELD_MAX_LENGTH } from '@/lib/processPayloadValidation';

/**
 * Collision-free name for a duplicated process: " (copy)", " (copy 2)", …
 * until no clash. Matching is case-INSENSITIVE, deliberately stricter than the
 * server's case-sensitive check, so the suggestion is always safe to submit.
 * A long base name is cut so the copy still fits the server's name limit.
 */
export function nextDuplicateName(baseName: string, existingNames: string[]): string {
  const taken = new Set(existingNames.map((n) => n.toLowerCase()));
  const named = (suffix: string) => {
    const room = PROCESS_FIELD_MAX_LENGTH.name - suffix.length;
    // a cut between the halves of a surrogate pair would leave half a character
    const base = baseName.length > room ? baseName.slice(0, room).replace(/[\uD800-\uDBFF]$/, '') : baseName;
    return `${base}${suffix}`;
  };
  const first = named(' (copy)');
  if (!taken.has(first.toLowerCase())) {
    return first;
  }
  let n = 2;
  while (taken.has(named(` (copy ${n})`).toLowerCase())) {
    n += 1;
  }
  return named(` (copy ${n})`);
}
