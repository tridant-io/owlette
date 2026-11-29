/**
 * @jest-environment jsdom
 *
 * A session request the server never answers must not hold the app on its loading word.
 * After SESSION_REQUEST_TIMEOUT_MS the auth listener aborts it and goes on to the user
 * document, as it does when the request fails; aborted rather than left running, so a
 * late answer can't set a cookie after a sign-out. It is then sent again, SESSION_RETRY_MS
 * after each one that went unanswered, until one answers or the user goes, and
 * `sessionUnanswered` says so meanwhile: /login waits on it instead of reloading.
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

import { AuthProvider, SESSION_REQUEST_TIMEOUT_MS, SESSION_RETRY_MS, useAuth } from '@/contexts/AuthContext';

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
let answers: Array<'never' | 'ok' | 'refused'> = [];
const posts: AbortSignal[] = [];
function scriptedFetch(_url: string, init?: RequestInit): Promise<Response> {
  // sign-out's DELETE
  if (init?.method !== 'POST') return Promise.resolve({ ok: true, text: async () => '' } as Response);
  const signal = init.signal as AbortSignal;
  posts.push(signal);
  const answer = answers.shift() ?? 'never';
  if (answer === 'never') {
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }
  return Promise.resolve({ ok: answer === 'ok', text: async () => '' } as Response);
}

function Probe() {
  return <span data-testid="unanswered">{String(useAuth().sessionUnanswered)}</span>;
}
const unanswered = () => screen.getByTestId('unanswered').textContent === 'true';

/** one unanswered request and the pause after it; a step each, since each timer is set once the last has run */
async function unansweredCycles(count: number) {
  for (let i = 0; i < count; i += 1) {
    await advance(SESSION_REQUEST_TIMEOUT_MS);
    await advance(SESSION_RETRY_MS);
  }
}

async function signedIn(user: unknown) {
  if (!authCallback) throw new Error('onAuthStateChanged was never subscribed');
  const callback = authCallback;
  act(() => {
    void callback(user);
  });
  await settle();
}

describe('after a session request goes unanswered', () => {
  beforeEach(() => {
    answers = [];
    posts.length = 0;
    global.fetch = jest.fn(scriptedFetch) as unknown as typeof fetch;
    render(<AuthProvider><Probe /></AuthProvider>);
  });

  it('sends it again until one answers, and says so meanwhile', async () => {
    answers = ['never', 'never', 'ok'];
    await signedIn(USER);
    expect(unanswered()).toBe(false);

    await advance(SESSION_REQUEST_TIMEOUT_MS);
    expect(unanswered()).toBe(true);
    expect(posts).toHaveLength(1);

    await advance(SESSION_RETRY_MS - 1);
    expect(posts).toHaveLength(1);
    await advance(1);
    expect(posts).toHaveLength(2);

    await unansweredCycles(1);
    expect(posts).toHaveLength(3);
    expect(unanswered()).toBe(false);

    await unansweredCycles(10);
    expect(posts).toHaveLength(3);
  });

  it('stops with a sign-out, and aborts the one in flight', async () => {
    await signedIn(USER);
    await unansweredCycles(1);
    expect(posts).toHaveLength(2);
    expect(posts[1].aborted).toBe(false);

    await signedIn(null);
    expect(posts[1].aborted).toBe(true);
    expect(unanswered()).toBe(false);

    await unansweredCycles(10);
    expect(posts).toHaveLength(2);
  });

  it('treats an id token it could not get as unanswered: no request went out', async () => {
    answers = ['ok'];
    const getIdToken = jest.fn().mockRejectedValueOnce(new Error('auth/network-request-failed')).mockResolvedValue('id-token');
    await signedIn({ ...USER, getIdToken });
    expect(unanswered()).toBe(true);
    expect(posts).toHaveLength(0);

    await advance(SESSION_RETRY_MS);
    expect(posts).toHaveLength(1);
    expect(unanswered()).toBe(false);
  });

  it('does not send one the server refused again: that was an answer', async () => {
    answers = ['refused'];
    await signedIn(USER);
    await unansweredCycles(10);

    expect(posts).toHaveLength(1);
    expect(unanswered()).toBe(false);
  });
});
