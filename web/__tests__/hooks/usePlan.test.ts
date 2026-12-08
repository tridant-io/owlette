/**
 * @jest-environment jsdom
 *
 * `usePlan` — the signed-in user's account plan from `/api/account/plan`. pins
 * one fetch per sign-in shared by every caller, nothing fetched before auth
 * settles, `plan` undefined while loading and after a failure, and a refresh
 * that keeps the plan it has while it reloads.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import type { AccountPlanOn } from '@/lib/planResponse';

let mockAuth: { user: { uid: string } | null; loading: boolean } = { user: null, loading: true };
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mockAuth,
}));

import { __resetPlanForTests, usePlan } from '@/hooks/usePlan';

const FREE: AccountPlanOn = {
  enforced: true,
  emailVerified: true,
  trial: { status: 'ended', endsAt: 1_700_000_000_000 },
  sites: [
    {
      siteId: 'site-a',
      name: 'site a',
      tier: 'free',
      standing: 'expired',
      inGoodStanding: false,
      billing: null,
      period: null,
      activeMachinesThisPeriod: 1,
    },
  ],
  free: {
    sitesUsed: 1,
    sitesLimit: 1,
    machinesUsed: 1,
    machinesLimit: 1,
    liveMachines: [{ siteId: 'site-a', machineId: 'kiosk-1' }],
  },
  siteCreation: { state: 'open', unpaidSite: null },
  foundersRemaining: null,
  linkAvailable: false,
  portalUrl: null,
};
const PRO: AccountPlanOn = {
  ...FREE,
  sites: [
    {
      ...FREE.sites[0],
      tier: 'pro',
      standing: 'active',
      inGoodStanding: true,
      billing: { tier: 'pro', founders: false, endsAt: null },
      period: { start: 1_700_000_000_000, end: 1_702_000_000_000 },
    },
  ],
  free: { sitesUsed: 0, sitesLimit: 1, machinesUsed: 0, machinesLimit: 1, liveMachines: [] },
};

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as unknown as Response;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('usePlan', () => {
  const fetchMock = jest.fn();
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    __resetPlanForTests();
    mockAuth = { user: { uid: 'u1' }, loading: false };
    originalFetch = global.fetch;
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(jsonResponse(FREE));
    global.fetch = fetchMock as unknown as typeof global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('fetches nothing while auth is loading or signed out', () => {
    mockAuth = { user: { uid: 'u1' }, loading: true };
    const { result, rerender } = renderHook(() => usePlan());
    expect(result.current).toMatchObject({ plan: undefined, loading: true, error: null });

    mockAuth = { user: null, loading: false };
    rerender();
    expect(result.current).toMatchObject({ plan: undefined, loading: false, error: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches once for every caller and hands each the same plan', async () => {
    const first = renderHook(() => usePlan());
    const second = renderHook(() => usePlan());
    expect(first.result.current).toMatchObject({ plan: undefined, loading: true });

    await waitFor(() => expect(first.result.current.plan).toEqual(FREE));
    expect(second.result.current.plan).toEqual(FREE);
    expect(first.result.current.loading).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/account/plan', { cache: 'no-store' });

    renderHook(() => usePlan());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves the plan undefined and surfaces the problem detail on a failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 500, detail: 'an internal error occurred.' }, 500));

    const { result } = renderHook(() => usePlan());

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.plan).toBeUndefined();
    expect(result.current.error).toBe('an internal error occurred.');
  });

  it('keeps the plan it has while a refresh reloads, then takes the new one', async () => {
    const { result } = renderHook(() => usePlan());
    await waitFor(() => expect(result.current.plan).toEqual(FREE));

    const reload = deferred<Response>();
    fetchMock.mockReturnValueOnce(reload.promise);
    let refreshed!: Promise<void>;
    act(() => {
      refreshed = result.current.refresh();
    });
    expect(result.current).toMatchObject({ plan: FREE, loading: true });

    await act(async () => {
      reload.resolve(jsonResponse(PRO));
      await refreshed;
    });
    expect(result.current).toMatchObject({ plan: PRO, loading: false });
  });

  it('keeps the plan it has when a refresh fails, and surfaces the problem', async () => {
    const { result } = renderHook(() => usePlan());
    await waitFor(() => expect(result.current.plan).toEqual(FREE));

    fetchMock.mockResolvedValue(jsonResponse({ status: 500, detail: 'an internal error occurred.' }, 500));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current).toMatchObject({ plan: FREE, loading: false, error: 'an internal error occurred.' });
  });

  describe('when the read answers 401', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    // a factor change re-issues the session cookie in its own response, and a
    // read sent in that gap carries the old one.
    it('asks once more a second later, and takes that answer', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ status: 401, detail: 'authentication required.' }, 401));

      const { result } = renderHook(() => usePlan());
      await act(async () => {
        await jest.advanceTimersByTimeAsync(999);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({ plan: undefined, loading: true, error: null });

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current).toMatchObject({ plan: FREE, loading: false, error: null });
    });

    it('gives up after the second 401', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ status: 401, detail: 'authentication required.' }, 401));

      const { result } = renderHook(() => usePlan());
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current).toMatchObject({ plan: undefined, loading: false, error: 'authentication required.' });
    });
  });

  it('drops the plan on sign-out and fetches again for the next account', async () => {
    const { result, rerender } = renderHook(() => usePlan());
    await waitFor(() => expect(result.current.plan).toEqual(FREE));

    mockAuth = { user: null, loading: false };
    rerender();
    expect(result.current.plan).toBeUndefined();

    fetchMock.mockResolvedValue(jsonResponse(PRO));
    mockAuth = { user: { uid: 'u2' }, loading: false };
    rerender();
    await waitFor(() => expect(result.current.plan).toEqual(PRO));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores an answer that lands after sign-out, so signing back in fetches afresh', async () => {
    const late = deferred<Response>();
    fetchMock.mockReturnValueOnce(late.promise);
    const { result, rerender } = renderHook(() => usePlan());

    mockAuth = { user: null, loading: false };
    rerender();
    await act(async () => {
      late.resolve(jsonResponse(FREE));
      await late.promise;
    });
    expect(result.current).toMatchObject({ plan: undefined, loading: false });

    fetchMock.mockResolvedValue(jsonResponse(PRO));
    mockAuth = { user: { uid: 'u1' }, loading: false };
    rerender();
    await waitFor(() => expect(result.current.plan).toEqual(PRO));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
