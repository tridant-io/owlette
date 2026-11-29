/** @jest-environment node */

/**
 * Signing out ends the login session on the server, so a copy of its cookie taken at any point
 * in that sign-in is refused afterwards, and the account's other browsers stay signed in.
 * Real session routes, real iron-session sealing and real `requireSession`; Firebase and the
 * browser's cookie jar are the inputs.
 */

import { NextRequest } from 'next/server';

const UID = 'u-sign-out';
const users = new Map<string, Record<string, unknown>>();
/** the cookie jar of the browser acting now */
let jar: Map<string, string>;
/** set to make every Firestore transaction fail */
let transactionError: Error | null = null;

jest.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => (value ? jar.set(name, value) : jar.delete(name)),
  }),
}));

jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: (handler: unknown) => handler }));
jest.mock('@/lib/authEvents.server', () => ({ recordSignIn: jest.fn(), recordAuthFailure: jest.fn() }));
jest.mock('@/lib/deviceTrust.server', () => ({
  DEVICE_TRUST_COOKIE: 'owlette_device_trust',
  findValidTrustedDevice: async () => false,
}));

jest.mock('@/lib/firebase-admin', () => {
  const snap = (id: string) => ({
    exists: users.has(id),
    data: () => (users.has(id) ? structuredClone(users.get(id)) : undefined),
  });
  const ref = (id: string) => ({
    id,
    get: async () => snap(id),
    collection: () => ({ get: async () => ({ size: 0 }) }),
  });
  return {
    getAdminAuth: () => ({
      // the test's id token is the uid it signs in as
      verifyIdToken: async (idToken: string) => ({
        uid: idToken,
        auth_time: Math.floor(Date.now() / 1000),
        firebase: { sign_in_provider: 'password' },
      }),
      getUser: async () => ({}),
    }),
    getAdminDb: () => ({
      collection: () => ({ doc: (id: string) => ref(id) }),
      runTransaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
        if (transactionError) throw transactionError;
        return cb({
          get: async (r: { id: string }) => snap(r.id),
          update: (r: { id: string }, payload: Record<string, unknown>) => {
            if (!users.has(r.id)) throw new Error('NOT_FOUND');
            users.set(r.id, { ...users.get(r.id), ...payload });
          },
        });
      },
    }),
  };
});

import { DELETE, POST } from '@/app/api/auth/session/route';
import { requireSession } from '@/lib/apiAuth.server';
import { markSessionMfaVerified } from '@/lib/sessionManager.server';

type Browser = Map<string, string>;

/** the every-load POST AuthContext makes with the browser's Firebase id token */
async function postSession(browser: Browser): Promise<void> {
  jar = browser;
  const res = await POST(
    new NextRequest('http://localhost/api/auth/session', {
      method: 'POST',
      body: JSON.stringify({ idToken: UID }),
    }),
  );
  expect(res.status).toBe(200);
}

/** password, then the second factor */
async function signIn(browser: Browser): Promise<void> {
  await postSession(browser);
  await markSessionMfaVerified();
}

async function signOut(browser: Browser): Promise<void> {
  jar = browser;
  expect((await DELETE()).status).toBe(200);
}

/** what a shared machine, an extension or a proxy log keeps of the browser's cookie */
function copyCookie(browser: Browser): string {
  const sealed = browser.get('__session');
  expect(sealed).toBeTruthy();
  return `__session=${sealed}`;
}

const replay = (cookie: string) =>
  requireSession(new NextRequest('http://localhost/api/sites', { headers: { cookie } }));

beforeEach(() => {
  users.set(UID, {
    email: 'sign-out@example.com',
    mfaEnrolled: true,
    requiresMfaSetup: false,
    mfaFactors: { totp: true, passkeys: 0 },
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  transactionError = null;
  jest.restoreAllMocks();
});

describe('signing out', () => {
  it('refuses every copy of the cookie, the one from sign-in and the one from a later page load', async () => {
    const laptop: Browser = new Map();
    await signIn(laptop);
    const atSignIn = copyCookie(laptop);
    await postSession(laptop);
    const afterReload = copyCookie(laptop);
    expect(afterReload).not.toBe(atSignIn);
    await expect(replay(atSignIn)).resolves.toBe(UID);
    await expect(replay(afterReload)).resolves.toBe(UID);

    await signOut(laptop);

    expect(laptop.has('__session')).toBe(false);
    for (const copy of [atSignIn, afterReload]) {
      await expect(replay(copy)).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
    }
  });

  it("leaves the account's other browsers signed in", async () => {
    const laptop: Browser = new Map();
    const phone: Browser = new Map();
    await signIn(laptop);
    await signIn(phone);

    await signOut(laptop);

    await expect(replay(copyCookie(phone))).resolves.toBe(UID);
  });

  it('lets the same browser sign in again, while the old copy stays refused', async () => {
    const laptop: Browser = new Map();
    await signIn(laptop);
    const old = copyCookie(laptop);
    await signOut(laptop);

    await signIn(laptop);

    await expect(replay(copyCookie(laptop))).resolves.toBe(UID);
    await expect(replay(old)).rejects.toMatchObject({ status: 401, code: 'session_revoked' });
  });

  it('carries no second factor from a signed-out cookie into a new sign-in', async () => {
    const laptop: Browser = new Map();
    await signIn(laptop);
    const old = laptop.get('__session')!;
    await signOut(laptop);

    // someone with the password and the copy
    const other: Browser = new Map([['__session', old]]);
    await postSession(other);

    await expect(replay(copyCookie(other))).rejects.toMatchObject({ status: 403, code: 'mfa_challenge_required' });
  });

  it('drops the record of sessions that have lapsed when it writes a new one', async () => {
    users.set(UID, { ...users.get(UID), signedOutSessions: { lapsed: Date.now() - 1_000 } });
    const laptop: Browser = new Map();
    await signIn(laptop);

    await signOut(laptop);

    const ended = users.get(UID)?.signedOutSessions as Record<string, number>;
    expect(Object.keys(ended)).toHaveLength(1);
    expect(ended.lapsed).toBeUndefined();
  });

  it('still clears the browser when the server cannot record the sign-out, and says it failed', async () => {
    const laptop: Browser = new Map();
    await signIn(laptop);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    transactionError = new Error('firestore unavailable');

    jar = laptop;
    expect((await DELETE()).status).toBe(500);
    expect(laptop.has('__session')).toBe(false);
  });

  it('writes nothing for an account that has no user document yet', async () => {
    users.delete(UID);
    const laptop: Browser = new Map();
    await postSession(laptop);

    await signOut(laptop);

    expect(users.has(UID)).toBe(false);
    expect(laptop.has('__session')).toBe(false);
  });
});
