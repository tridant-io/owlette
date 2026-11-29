/**
 * @jest-environment jsdom
 *
 * A session request the server never answers must not hold the app on its loading word.
 * After SESSION_REQUEST_TIMEOUT_MS the auth listener aborts it and goes on to the user
 * document, as it does when the request fails; aborted rather than left running, so a
 * late answer can't set a cookie after a sign-out.
 */
import { act, render } from '@testing-library/react';

jest.mock('@/lib/firebase', () => ({ auth: {}, db: {}, storage: null }));

type AuthCallback = (user: unknown) => Promise<void>;
let authCallback: AuthCallback | null = null;

jest.mock('firebase/auth', () => ({
  onAuthStateChanged: jest.fn((_auth: unknown, cb: AuthCallback) => {
    authCallback = cb;
    return () => {};
  }),
  GoogleAuthProvider: class {},
  EmailAuthProvider: { credential: jest.fn() },
  signInWithEmailAndPassword: jest.fn(),
  createUserWithEmailAndPassword: jest.fn(),
  signOut: jest.fn(),
  getAdditionalUserInfo: jest.fn(),
  signInWithPopup: jest.fn(),
  updateProfile: jest.fn(),
  updatePassword: jest.fn(),
  reauthenticateWithCredential: jest.fn(),
}));

const listened = new Set<string>();

jest.mock('firebase/firestore', () => ({
  doc: jest.fn((_db: unknown, ...path: string[]) => ({ __path: path.join('/') })),
  setDoc: jest.fn(async () => {}),
  collectionGroup: jest.fn((_db: unknown, id: string) => ({ __path: `group:${id}` })),
  where: jest.fn(() => ({})),
  query: jest.fn((ref: unknown) => ref),
  onSnapshot: jest.fn((ref: { __path: string }) => {
    listened.add(ref.__path);
    return () => {};
  }),
}));

jest.mock('firebase/storage', () => ({
  ref: jest.fn(),
  uploadBytes: jest.fn(),
  getDownloadURL: jest.fn(),
  deleteObject: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  setUser: jest.fn(),
  captureMessage: jest.fn(),
  captureException: jest.fn(),
}));

import { AuthProvider, SESSION_REQUEST_TIMEOUT_MS } from '@/contexts/AuthContext';

const USER = { uid: 'dylan', email: 'dylan@example.com', displayName: 'Dylan', getIdToken: async () => 'id-token' };

/** a session request that answers only by being aborted */
let sessionSignal: AbortSignal | undefined;
function hangingFetch(_url: string, init?: RequestInit): Promise<Response> {
  sessionSignal = init?.signal ?? undefined;
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await settle();
}

beforeEach(() => {
  jest.useFakeTimers();
  authCallback = null;
  sessionSignal = undefined;
  listened.clear();
  global.fetch = jest.fn(hangingFetch) as unknown as typeof fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('a session request that never answers is given up after the timeout, and the user document is listened to', async () => {
  render(<AuthProvider>{null}</AuthProvider>);
  if (!authCallback) throw new Error('onAuthStateChanged was never subscribed');
  const callback = authCallback;
  act(() => {
    void callback(USER);
  });
  await settle();

  expect(global.fetch).toHaveBeenCalledWith('/api/auth/session', expect.objectContaining({ method: 'POST' }));
  expect(listened.has('users/dylan')).toBe(false);

  await advance(SESSION_REQUEST_TIMEOUT_MS - 1);
  expect(listened.has('users/dylan')).toBe(false);

  await advance(1);
  expect(listened.has('users/dylan')).toBe(true);
  expect(sessionSignal?.aborted).toBe(true);
});
