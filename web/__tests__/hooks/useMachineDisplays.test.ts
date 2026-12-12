/**
 * @jest-environment jsdom
 *
 * `useMachineDisplays` reads a machine's display profile for its swoop picker
 * card: null until it is read, where there is none and when the read fails.
 */
import { renderHook, act } from '@testing-library/react';

// override the global `{ db: null }` mock — the hook early-returns on null db.
jest.mock('@/lib/firebase', () => ({ db: {} }));

type Snap = { data: () => Record<string, unknown> | undefined };
type Listener = { next: (snap: Snap) => void; error: (error: Error) => void };

const listeners = new Map<string, Listener>();
const unsubscribe = jest.fn();

jest.mock('firebase/firestore', () => ({
  doc: jest.fn((_db: unknown, ...path: string[]) => ({ __path: path.join('/') })),
  onSnapshot: jest.fn((ref: { __path: string }, next: Listener['next'], error: Listener['error']) => {
    listeners.set(ref.__path, { next, error });
    return unsubscribe;
  }),
}));

import { useMachineDisplays } from '@/hooks/useMachineDisplays';

const PATH = 'sites/site1/machines/m1/hardware/display';
const MONITOR = { friendlyName: 'DELL', resolution: { width: 1920, height: 1080 }, refreshHz: 60, rotation: 0, primary: true };

const emit = (path: string, data: Record<string, unknown> | undefined) =>
  act(() => listeners.get(path)!.next({ data: () => data }));

beforeEach(() => {
  listeners.clear();
  unsubscribe.mockClear();
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});

describe('useMachineDisplays', () => {
  it("reads the machine's display profile, and only that", () => {
    const { result } = renderHook(() => useMachineDisplays('site1', 'm1'));
    expect([...listeners.keys()]).toEqual([PATH]);
    expect(result.current).toBeNull();

    emit(PATH, { monitors: [MONITOR] });
    expect(result.current).toEqual([{ name: 'DELL', width: 1920, height: 1080, hz: 60, primary: true }]);
  });

  it('distinguishes zero monitors from a failed or incomplete report', () => {
    const { result } = renderHook(() => useMachineDisplays('site1', 'm1'));
    emit(PATH, { monitors: [], enumerationFailed: false });
    expect(result.current).toEqual([]);
    emit(PATH, { monitors: [], enumerationFailed: true });
    expect(result.current).toBeNull();
    emit(PATH, { monitors: [{ friendlyName: 'DELL' }] });
    expect(result.current).toBeNull();
  });

  it('is null where the machine reports no profile, and when the read fails', () => {
    const { result } = renderHook(() => useMachineDisplays('site1', 'm1'));
    emit(PATH, undefined);
    expect(result.current).toBeNull();

    emit(PATH, { monitors: [MONITOR] });
    expect(result.current).toHaveLength(1);
    act(() => listeners.get(PATH)!.error(new Error('permission-denied')));
    expect(result.current).toBeNull();
  });

  it("never shows one machine's displays on another, and stops listening on the way out", () => {
    const { result, rerender, unmount } = renderHook(({ id }) => useMachineDisplays('site1', id), {
      initialProps: { id: 'm1' },
    });
    emit(PATH, { monitors: [MONITOR] });
    expect(result.current).toHaveLength(1);

    rerender({ id: 'm2' });
    expect(result.current).toBeNull();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });

  it('reads nothing without a site or a machine', () => {
    renderHook(() => useMachineDisplays('', 'm1'));
    renderHook(() => useMachineDisplays('site1', ''));
    expect(listeners.size).toBe(0);
  });
});
