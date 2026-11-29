/**
 * Three things end a login session before its expiry:
 * - `users/{uid}.sessionsValidAfter` (epoch ms), set by a factor change (`applyMfaFactorChange`),
 *   or by a sign-out that finds the record of sign-outs full;
 * - Firebase Auth's `tokensValidAfterTime` for the uid, which a password reset or change moves;
 * - signing out, which keeps the session's id in `users/{uid}.signedOutSessions` (`recordSignOut`).
 * The first two end every session minted before them, signing out only that one. An account
 * with none of these keeps every session it has.
 */

import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';

/** how long a login session lasts. every caller mints this, so a cookie from before `issuedAt` is dated by its expiry */
export const SESSION_LIFETIME_DAYS = 7;
const SESSION_LIFETIME_MS = SESSION_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

/** the longest a sign-in may ask for (`durationDays`); iron-session's 14-day seal lapses sooner */
export const MAX_SESSION_LIFETIME_DAYS = 30;
const MAX_SESSION_LIFETIME_MS = MAX_SESSION_LIFETIME_DAYS * 24 * 60 * 60 * 1000;

/** past this many sign-outs on record, the next one ends every session instead, so `users/{uid}` stays small */
const MAX_SIGNED_OUT_SESSIONS = 100;

/** how long one Auth lookup answers for a uid, per instance */
const REVOCATION_CACHE_MS = 60_000;

const revocations = new Map<string, { at: number; revokedAt: Promise<number | null> }>();

/** What ends a session early: the account's two fields and its Firebase revocation. */
export interface SessionCutoffs {
  sessionsValidAfter?: unknown;
  signedOutSessions?: unknown;
  tokensRevokedAt?: number | null;
}

/** The cutoffs a `users/{uid}` document holds, with the uid's Firebase revocation when known. */
export function accountCutoffs(
  account: FirebaseFirestore.DocumentData | undefined,
  tokensRevokedAt?: number | null,
): SessionCutoffs {
  return {
    sessionsValidAfter: account?.sessionsValidAfter,
    signedOutSessions: account?.signedOutSessions,
    tokensRevokedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSignedOut(sessionId: string | undefined, signedOutSessions: unknown): boolean {
  return typeof sessionId === 'string' && isRecord(signedOutSessions) && Object.hasOwn(signedOutSessions, sessionId);
}

export function sessionIssuedAt(session: { issuedAt?: number; expiresAt?: number }): number {
  if (typeof session.issuedAt === 'number') return session.issuedAt;
  return typeof session.expiresAt === 'number' ? session.expiresAt - SESSION_LIFETIME_MS : 0;
}

/** Was this session signed out, or minted before a cutoff? A missing cutoff cuts nothing. */
export function sessionRevoked(
  session: { issuedAt?: number; expiresAt?: number; sessionId?: string },
  cutoffs: SessionCutoffs,
): boolean {
  const issuedAt = sessionIssuedAt(session);
  return (
    isSignedOut(session.sessionId, cutoffs.signedOutSessions) ||
    [cutoffs.sessionsValidAfter, cutoffs.tokensRevokedAt].some(
      (cutoff) => typeof cutoff === 'number' && issuedAt < cutoff,
    )
  );
}

/**
 * Signs one session out on the server, so every copy of its cookie is refused. The id is kept for
 * the longest life any copy can have, since every re-mint of the sign-in keeps it and may ask for
 * up to MAX_SESSION_LIFETIME_DAYS; lapsed ids are dropped as it writes. With MAX_SIGNED_OUT_SESSIONS
 * still on record it sets `sessionsValidAfter`, which ends every session of the account, and starts
 * the record again from this one. An account with no user document yet keeps nothing, since a write
 * here would create the document.
 */
export async function recordSignOut(uid: string, sessionId: string): Promise<void> {
  const db = getAdminDb();
  const ref = db.collection('users').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const recorded = snap.data()?.signedOutSessions;
    if (isSignedOut(sessionId, recorded)) return;
    const now = Date.now();
    const thisOne = { [sessionId]: now + MAX_SESSION_LIFETIME_MS };
    const live = isRecord(recorded)
      ? Object.fromEntries(Object.entries(recorded).filter(([, until]) => typeof until === 'number' && until > now))
      : {};
    if (Object.keys(live).length >= MAX_SIGNED_OUT_SESSIONS) {
      console.warn('[sessionCutoff] sign-out record full for', uid, '— ending every session instead');
      // the cutoff is strict, so a session minted this same millisecond survives it: keep this
      // one's id so the sign-out itself never depends on the clock
      // never move an existing cutoff backwards when instances' clocks disagree
      const previous = snap.data()?.sessionsValidAfter;
      const cutoff = typeof previous === 'number' ? Math.max(now, previous) : now;
      tx.update(ref, { sessionsValidAfter: cutoff, signedOutSessions: thisOne });
      return;
    }
    tx.update(ref, { signedOutSessions: { ...live, ...thisOne } });
  });
}

async function lookUpRevocation(uid: string, previous?: Promise<number | null>): Promise<number | null> {
  try {
    const { tokensValidAfterTime } = await getAdminAuth().getUser(uid);
    const revokedAt = tokensValidAfterTime ? Date.parse(tokensValidAfterTime) : NaN;
    return Number.isFinite(revokedAt) ? revokedAt : null;
  } catch (err) {
    // fails open: refusing here would sign every user out for as long as Auth is down. the last
    // value seen still applies, as do the account's own cutoff and the session's expiry.
    console.error('[sessionCutoff] token revocation lookup failed for', uid, err);
    return previous ?? null;
  }
}

/** Firebase's last token revocation for the uid, looked up at most once a minute per instance. */
export function tokensRevokedAt(uid: string): Promise<number | null> {
  const cached = revocations.get(uid);
  if (cached && Date.now() - cached.at < REVOCATION_CACHE_MS) return cached.revokedAt;
  const revokedAt = lookUpRevocation(uid, cached?.revokedAt);
  revocations.set(uid, { at: Date.now(), revokedAt });
  return revokedAt;
}
