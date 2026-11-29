/**
 * @jest-environment jsdom
 *
 * `useFirestoreAnswering` turns false once the user's document has gone ten seconds
 * without a snapshot from the server, and true again with the next one. A snapshot from
 * cache is the sdk standing in for a server it can't reach, so it doesn't count.
 */
import { renderHook, act } from '@testing-library/react';

// override the global `{ db: null }` mock: the hook does nothing without a db
jest.mock('@/lib/firebase', () => ({ db: {} }));

type Snap = { metadata: { fromCache: boolean } };
type OnNext = (snap: Snap) => void;
type OnError = (error: Error) => void;

let onNext: OnNext | null = null;
let onError: OnError | null = null;
let docPath = '';
let options: unknown = null;
const unsubscribe = jest.fn();

jest.mock('firebase/firestore', () => ({
  doc: jest.fn((_db: unknown, ...path: string[]) => ({ __path: path.join('/') })),
  onSnapshot: jest.fn((ref: { __path: string }, opts: unknown, next: OnNext, error: OnError) => {
    docPath = ref.__path;
    options = opts;
    onNext = next;
    onError = error;
    return unsubscribe;
  }),
}));

import { onSnapshot } from 'firebase/firestore';
import { FIRESTORE_ANSWER_TIMEOUT_MS, useFirestoreAnswering } from '@/hooks/useFirestoreAnswering';

function emit(fromCache: boolean) {
  const next = onNext;
  if (!next) throw new Error('no listener registered');
  act(() => next({ metadata: { fromCache } }));
}

function wait(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  onNext = null;
  onError = null;
  docPath = '';
  options = null;
  unsubscribe.mockClear();
  (onSnapshot as jest.Mock).mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

it('watches the user document, metadata changes included', () => {
  renderHook(() => useFirestoreAnswering('u1'));
  expect(docPath).toBe('users/u1');
  expect(options).toEqual({ includeMetadataChanges: true });
});

it('stays answering until ten seconds pass with no answer from the server', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));

  wait(FIRESTORE_ANSWER_TIMEOUT_MS - 1);
  expect(result.current).toBe(true);

  wait(1);
  expect(result.current).toBe(false);
});

it('a snapshot from cache is not an answer', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));

  emit(true);
  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(result.current).toBe(false);
});

it('answers again with the next snapshot from the server', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));
  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(result.current).toBe(false);

  emit(false);
  expect(result.current).toBe(true);
});

it('a server that answered and then went quiet gets ten seconds before it reads as gone', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));
  emit(false);

  emit(true);
  wait(FIRESTORE_ANSWER_TIMEOUT_MS - 1);
  expect(result.current).toBe(true);

  wait(1);
  expect(result.current).toBe(false);
});

it('a blip shorter than the wait never shows', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));
  emit(false);

  emit(true);
  wait(FIRESTORE_ANSWER_TIMEOUT_MS / 2);
  emit(false);
  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(result.current).toBe(true);
});

it('a refusal from the server is an answer', () => {
  const { result } = renderHook(() => useFirestoreAnswering('u1'));
  const error = onError;
  if (!error) throw new Error('no listener registered');

  act(() => error(new Error('permission-denied')));
  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(result.current).toBe(true);
});

it('signed out, nothing is watched and nothing waits', () => {
  const { result } = renderHook(() => useFirestoreAnswering(null));

  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(onSnapshot).not.toHaveBeenCalled();
  expect(result.current).toBe(true);
});

it('a quiet server is not carried over to the next user, and unmounting stops the watch', () => {
  const { result, rerender, unmount } = renderHook(({ uid }) => useFirestoreAnswering(uid), {
    initialProps: { uid: 'u1' },
  });
  wait(FIRESTORE_ANSWER_TIMEOUT_MS);
  expect(result.current).toBe(false);

  rerender({ uid: 'u2' });
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(docPath).toBe('users/u2');
  expect(result.current).toBe(true);

  unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});
