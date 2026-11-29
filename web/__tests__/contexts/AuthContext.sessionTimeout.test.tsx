/**
 * @jest-environment jsdom
 *
 * A session request the server never answers must not hold the app on its loading word.
 * After SESSION_REQUEST_TIMEOUT_MS the auth listener aborts it and goes on to the user
 * document, as it does when the request fails; aborted rather than left running, so a
 * late answer can't set a cookie after a sign-out. One that went unanswered, or that the
 * server failed, is sent again after a pause that doubles from SESSION_RETRY_MS to
 * SESSION_RETRY_MAX_MS, until one settles or the user goes, and `sessionRetrying` says so
 * meanwhile: /login waits on it instead of reloading.
 */
import { act, render, screen } from '@testing-library/react';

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

import { AuthProvider, SESSION_REQUEST_TIMEOUT_MS, SESSION_RETRY_MAX_MS, SESSION_RETRY_MS, useAuth } from '@/contexts/AuthContext';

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


/** what the server does with each session POST, in order; past the end it never answers */
let answers: Array<'never' | 'ok' | 'refused' | 'failed'> = [];
const STATUS = { ok: 200, refused: 401, failed: 503 } as const;
const posts: AbortSignal[] = [];
function scriptedFetch(_url: string, init?: RequestInit): Promise<Response> {
  // sign-out's DELETE
  if (init?.method !== 'POST') return Promise.resolve({ ok: true, status: 200, text: async () => '' } as Response);
  const signal = init.signal as AbortSignal;
  posts.push(signal);
  const answer = answers.shift() ?? 'never';
  if (answer === 'never') {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }
  const status = STATUS[answer];
  return Promise.resolve({ ok: status < 300, status, text: async () => '' } as Response);
}

function Probe() {
  return <span data-testid="retrying">{String(useAuth().sessionRetrying)}</span>;
}
const retrying = () => screen.getByTestId('retrying').textContent === 'true';

/** the next request goes out `ms` after the last one ended, not a moment sooner */
async function expectNextPostAfter(ms: number) {
  const before = posts.length;
  await advance(ms - 1);
  expect(posts).toHaveLength(before);
  await advance(1);
  expect(posts).toHaveLength(before + 1);
}

/** ten minutes, a step at a time: each timer is set once the last has run */
async function waitLong() {
  for (let i = 0; i < 10; i += 1) await advance(SESSION_RETRY_MAX_MS);
}

async function signedIn(user: unknown) {
  if (!authCallback) throw new Error('onAuthStateChanged was never subscribed');
  const callback = authCallback;
  act(() => {
    void callback(user);
  });
  await settle();
}

describe('a session request that does not settle', () => {
  beforeEach(() => {
    answers = [];
    posts.length = 0;
    global.fetch = jest.fn(scriptedFetch) as unknown as typeof fetch;
    render(<AuthProvider><Probe /></AuthProvider>);
  });

  it('is sent again after pauses that double to a minute, until one answers, and says so meanwhile', async () => {
    answers = ['never', 'never', 'never', 'never', 'never', 'never', 'ok'];
    await signedIn(USER);
    expect(retrying()).toBe(false);

    await advance(SESSION_REQUEST_TIMEOUT_MS);
    expect(retrying()).toBe(true);
    expect(posts).toHaveLength(1);

    for (const wait of [5_000, 10_000, 20_000, 40_000, SESSION_RETRY_MAX_MS]) {
      await expectNextPostAfter(wait);
      await advance(SESSION_REQUEST_TIMEOUT_MS);
      expect(retrying()).toBe(true);
    }
    await expectNextPostAfter(SESSION_RETRY_MAX_MS);
    expect(retrying()).toBe(false);

    await waitLong();
    expect(posts).toHaveLength(7);
  });

  it('is sent again when the server fails it (a 503)', async () => {
    answers = ['failed', 'ok'];
    await signedIn(USER);
    expect(retrying()).toBe(true);
    expect(posts).toHaveLength(1);

    await expectNextPostAfter(SESSION_RETRY_MS);
    expect(retrying()).toBe(false);
  });

  it('is not sent again when the server refused it (a 401): asking again would not change that', async () => {
    answers = ['refused'];
    await signedIn(USER);
    await waitLong();

    expect(posts).toHaveLength(1);
    expect(retrying()).toBe(false);
  });

  it('counts an id token it could not get as unanswered: no request went out', async () => {
    answers = ['ok'];
    const getIdToken = jest.fn().mockRejectedValueOnce(new Error('auth/network-request-failed')).mockResolvedValue('id-token');
    await signedIn({ ...USER, getIdToken });
    expect(retrying()).toBe(true);
    expect(posts).toHaveLength(0);

    await expectNextPostAfter(SESSION_RETRY_MS);
    expect(retrying()).toBe(false);
  });

  it('stops with a sign-out, and aborts the one in flight', async () => {
    await signedIn(USER);
    await advance(SESSION_REQUEST_TIMEOUT_MS);
    await expectNextPostAfter(SESSION_RETRY_MS);
    expect(posts[1].aborted).toBe(false);

    await signedIn(null);
    expect(posts[1].aborted).toBe(true);
    expect(retrying()).toBe(false);

    await waitLong();
    expect(posts).toHaveLength(2);
  });
});
