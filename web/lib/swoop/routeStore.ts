/**
 * this tab's note that the direct route to one machine was bad, so the next
 * session goes over the relay.
 *
 * ice asks only whether a route is up, and a bad one can stay up: a phone and
 * a machine on one wifi lost half the packets between them, and every new
 * session took that route again (2026-12-30). it expires, because the network
 * it was true of may be gone. sessionStorage, like the codec choice beside it:
 * a reload keeps it, and storage that is missing or refused only means every
 * route is tried.
 */

const AVOID_DIRECT_MS = 10 * 60_000;

const key = (siteId: string, machineId: string) => `owlette.swoop.avoidDirect/${siteId}/${machineId}`;

export function avoidsDirect(siteId: string, machineId: string): boolean {
  try {
    const age = Date.now() - Number(sessionStorage.getItem(key(siteId, machineId)) ?? NaN);
    return age >= 0 && age < AVOID_DIRECT_MS;
  } catch {
    return false;
  }
}

export function setAvoidsDirect(siteId: string, machineId: string, avoid: boolean): void {
  try {
    if (avoid) sessionStorage.setItem(key(siteId, machineId), String(Date.now()));
    else sessionStorage.removeItem(key(siteId, machineId));
  } catch {
    // unstorable: the next session tries every route
  }
}
