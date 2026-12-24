/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * the viewer page when the session is over. inside owlette swoop a session
 * something else ended stays as its session tab, in the main window and in a
 * session's own window alike (dev/active/swoop-session-tabs, decision 10): the
 * page neither goes back to the picker nor closes its window. so does a
 * session counting down to a reconnect, a refusal or a failure, and so does
 * the page in a browser. the session hook is a stand-in, so each state is set
 * directly.
 */

import { createRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { SwoopSessionState, SwoopStats } from '@/hooks/useSwoopSession';
import SwoopPage from '@/app/swoop/[siteId]/[machineId]/page';
import { SwoopTabsHost } from '@/components/swoop/SwoopTabsHost';

const APP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 owlette-swoop-viewer/4.1.8';

const mockRouter = { push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() };
// the address the page is on: the tabs host reads it for its first render, as the page reads its own
let mockQuery = '';
jest.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  usePathname: () => '/swoop/site-1/machine-1',
  useSearchParams: () => new URLSearchParams(mockQuery),
}));

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    mfaFactors: { totp: true, passkeys: 0 },
    isSiteAdmin: () => false,
    isSiteOwner: () => false,
    machineScope: () => null,
    isMachineAdmin: () => false,
    siteRole: () => 'member',
  }),
}));

jest.mock('@/hooks/useFirestore', () => ({
  useMachines: () => ({ machines: [], loading: false, error: null }),
}));

const mockDisplays = jest.fn((): [] | null => null);
jest.mock('@/hooks/useMachineDisplays', () => ({ useMachineDisplays: () => mockDisplays() }));

const mockView: {
  state: SwoopSessionState;
  retryIn: number | null;
  error: string | null;
  refusal?: string | null;
  endDetail?: string | null;
} = {
  state: 'connected',
  retryIn: null,
  error: null,
};
const mockStats = {
  signal: 'open',
  receiver: { metaRecords: 0 },
  feedback: null,
  frame: null,
  leaseExpiresAt: 0,
  linkUp: true,
  stall: { recovery: 'none', episodes: 0, kind: null },
} as unknown as SwoopStats;
const mockVideoRef = createRef<HTMLVideoElement>();
const mockCanvasRef = createRef<HTMLCanvasElement>();
const mockStageRef = createRef<HTMLDivElement>();
const mockStepUp = { required: false, enrolled: true, submitProof: jest.fn(), cancel: jest.fn() };
const mockAsked = jest.fn();
// the stand-in renders its view again when its state moves, as the real hook does: in owlette
// swoop the view is a session tab, which a render of the page above it does not reach
const mockMoved = new Set<() => void>();
let mockMoves = 0;
const mockFollow = (moved: () => void) => {
  mockMoved.add(moved);
  return () => mockMoved.delete(moved);
};
jest.mock('@/hooks/useSwoopSession', () => ({
  useSwoopSession: (...asked: unknown[]) => (
    jest.requireActual<typeof import('react')>('react').useSyncExternalStore(mockFollow, () => mockMoves),
    mockAsked(...asked),
    {
      ...mockView,
      stats: mockStats,
      session: null,
      videoRef: mockVideoRef,
      canvasRef: mockCanvasRef,
      stageRef: mockStageRef,
      stepUp: mockStepUp,
      end: jest.fn(),
      reconnect: jest.fn(),
      noPath: null,
    }
  ),
}));

type TauriHolder = { __TAURI__?: unknown };

/** the app's `window.__TAURI__` on a window with this label, as far as the page uses it. */
function fakeBridge(label: string) {
  const close = jest.fn(() => Promise.resolve());
  const appWindow = {
    label,
    close,
    minimize: jest.fn(() => Promise.resolve()),
    toggleMaximize: jest.fn(() => Promise.resolve()),
    isMaximized: jest.fn(() => Promise.resolve(false)),
    onResized: jest.fn(() => Promise.resolve(() => {})),
  };
  (window as TauriHolder).__TAURI__ = { window: { getCurrentWindow: () => appWindow } };
  return close;
}

let params: Promise<{ siteId: string; machineId: string }>;
let searchParams: Promise<Record<string, string>>;
// as the swoop layout mounts it: inside owlette swoop the session is a tab of the tabs host
const page = () => (
  <TooltipProvider>
    <SwoopTabsHost>
      <SwoopPage params={params} searchParams={searchParams} />
    </SwoopTabsHost>
  </TooltipProvider>
);

/** the viewer, connected, with fake timers from here on. */
async function openViewer(query: Record<string, string> = {}) {
  params = Promise.resolve({ siteId: 'site-1', machineId: 'machine-1' });
  searchParams = Promise.resolve(query);
  mockQuery = new URLSearchParams(query).toString();
  const view = await act(async () => render(page()));
  jest.useFakeTimers();
  return view;
}

function moveTo(view: ReturnType<typeof render>, next: Partial<typeof mockView>) {
  Object.assign(mockView, next);
  act(() => {
    mockMoves += 1;
    for (const moved of mockMoved) moved();
    view.rerender(page());
  });
}

const wait = (ms: number) => act(() => jest.advanceTimersByTime(ms));

beforeEach(() => {
  mockStats.receiver.metaRecords = 0;
  mockDisplays.mockReturnValue(null);
  Object.assign(mockView, { state: 'connected', retryIn: null, error: null, refusal: null, endDetail: null });
  mockRouter.replace.mockClear();
  mockRouter.push.mockClear();
  jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete (window as TauriHolder).__TAURI__;
});

it('inside owlette swoop, an ended session stays in the main window: no return to the picker, no close', async () => {
  const close = fakeBridge('main');
  const view = await openViewer();
  moveTo(view, { state: 'ended' });
  wait(5000);
  expect(screen.getByRole('alert')).toHaveTextContent('session ended');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  expect(mockRouter.push).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it("an ended session stays in a session's own window too: the window does not close", async () => {
  const close = fakeBridge('swoop-site-1/machine-1');
  const view = await openViewer();
  moveTo(view, { state: 'ended', error: 'this session was ended from elsewhere.' });
  wait(5000);
  expect(screen.getByRole('alert')).toHaveTextContent('this session was ended from elsewhere.');
  expect(close).not.toHaveBeenCalled();
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

it('a refusal before any picture keeps its notice', async () => {
  Object.assign(mockView, { state: 'connecting' });
  const close = fakeBridge('main');
  const view = await openViewer();
  moveTo(view, { state: 'ended', error: "you're on this machine." });
  expect(screen.getByRole('alert')).toHaveTextContent("you're on this machine.");
  wait(5000);
  expect(mockRouter.replace).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toBeInTheDocument();
});

it('warns while waiting for a machine that reported no monitors, then clears the warning on a live picture', async () => {
  mockDisplays.mockReturnValue([]);
  mockView.state = 'connecting';
  const view = await openViewer();
  expect(screen.getByText('no monitor reported')).toBeInTheDocument();
  expect(screen.getByText(/monitor is connected to the remote machine/)).toBeInTheDocument();
  moveTo(view, { state: 'connected' });
  expect(screen.queryByText('no monitor reported')).toBeNull();
});

it('suggests a monitor check on a slow start and clears it for the next connection', async () => {
  const view = await openViewer();
  moveTo(view, { state: 'connecting' });
  wait(4_999);
  expect(screen.getByText('connecting')).toBeInTheDocument();
  wait(1);
  expect(screen.getByText(/monitor is connected and awake/)).toBeInTheDocument();
  expect(screen.queryByText('no monitor reported')).toBeNull();
  moveTo(view, { state: 'connected' });
  expect(screen.queryByText(/monitor is connected and awake/)).toBeNull();
  moveTo(view, { state: 'connecting' });
  expect(screen.getByText('connecting')).toBeInTheDocument();
});

it('stops suggesting a monitor check as soon as the host sends video, even before playback', async () => {
  const view = await openViewer();
  mockDisplays.mockReturnValue([]);
  moveTo(view, { state: 'connecting' });
  expect(screen.getByText('no monitor reported')).toBeInTheDocument();
  mockStats.receiver.metaRecords = 1;
  moveTo(view, { state: 'connecting' });
  expect(screen.queryByText(/monitor/)).toBeNull();
  wait(5_000);
  expect(screen.getByText('starting video')).toBeInTheDocument();
});

it('keeps the no-display notice and offers a retry when the streamer confirms it', async () => {
  const view = await openViewer();
  moveTo(view, {
    state: 'error',
    refusal: 'no_capture_source',
    error: 'no active display detected on this machine.',
    endDetail: 'capture: no attached output to duplicate',
  });
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('connect or wake a monitor');
  expect(alert).not.toHaveTextContent('no attached output to duplicate');
  expect(screen.getByRole('button', { name: 'try again' })).toBeEnabled();
});

it('stays while the session counts down to a reconnect', async () => {
  fakeBridge('main');
  const view = await openViewer();
  moveTo(view, { state: 'ended', retryIn: 3 });
  wait(5000);
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

it('a refusal or failure keeps its notice', async () => {
  const close = fakeBridge('swoop-site-1/machine-1');
  const view = await openViewer();
  moveTo(view, { state: 'error', error: 'this machine did not answer.' });
  wait(5000);
  expect(screen.getByRole('alert')).toHaveTextContent('this machine did not answer.');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('a machine that left the site keeps its notice in owlette swoop too', async () => {
  const close = fakeBridge('main');
  const view = await openViewer();
  moveTo(view, { state: 'error', error: 'this machine has left the site.' });
  wait(5000);
  expect(screen.getByRole('alert')).toHaveTextContent('this machine has left the site.');
  expect(mockRouter.replace).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

it('in a browser an ended session stays on the page', async () => {
  jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA.replace(' owlette-swoop-viewer/4.1.8', ''));
  const view = await openViewer();
  moveTo(view, { state: 'ended' });
  wait(5000);
  expect(screen.getByRole('alert')).toHaveTextContent('session ended');
  expect(mockRouter.replace).not.toHaveBeenCalled();
});

/**
 * a disconnected session gives fullscreen back, in a browser and in the app
 * alike, and lets the pointer go: the notice and the way on are on the page,
 * not over the picture. jsdom has no fullscreen api, so the stage's fullscreen
 * and the two exits are stand-ins.
 */
it('asks for control, or to watch where the url says view=1', async () => {
  await openViewer();
  expect(mockAsked).toHaveBeenLastCalledWith('site-1', 'machine-1', { control: true, active: true, firstDisplay: null });
  cleanup();
  jest.useRealTimers();

  await openViewer({ view: '1' });
  expect(mockAsked).toHaveBeenLastCalledWith('site-1', 'machine-1', { control: false, active: true, firstDisplay: null });
});

describe('leaving fullscreen on a disconnect', () => {
  let exitFullscreen: jest.Mock;
  let exitPointerLock: jest.Mock;

  /** the page with its stage in fullscreen and the pointer locked to it. */
  async function openFullscreen() {
    const view = await openViewer();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => mockStageRef.current });
    return view;
  }

  beforeEach(() => {
    exitFullscreen = jest.fn(() => Promise.resolve());
    exitPointerLock = jest.fn();
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
    Object.defineProperty(document, 'exitPointerLock', { configurable: true, value: exitPointerLock });
  });

  afterEach(() => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    delete (document as { exitPointerLock?: unknown }).exitPointerLock;
  });

  it('inside owlette swoop, an ended session leaves fullscreen at once, and stays', async () => {
    fakeBridge('main');
    const view = await openFullscreen();
    moveTo(view, { state: 'ended' });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(exitPointerLock).toHaveBeenCalledTimes(1);
    wait(5000);
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it('in a browser, a failure leaves fullscreen too', async () => {
    jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(APP_UA.replace(' owlette-swoop-viewer/4.1.8', ''));
    const view = await openFullscreen();
    moveTo(view, { state: 'error', error: 'this machine did not answer.' });
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(exitPointerLock).toHaveBeenCalledTimes(1);
  });

  it('a refused exit is ignored', async () => {
    exitFullscreen.mockImplementation(() => Promise.reject(new TypeError('not in fullscreen')));
    const view = await openFullscreen();
    moveTo(view, { state: 'ended' });
    await act(async () => {});
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
  });

  it('keeps fullscreen while the session counts down to a reconnect, ended or failed', async () => {
    const view = await openFullscreen();
    moveTo(view, { state: 'ended', retryIn: 3 });
    moveTo(view, { state: 'error', retryIn: 2 });
    moveTo(view, { state: 'connecting', retryIn: null });
    moveTo(view, { state: 'connected' });
    expect(exitFullscreen).not.toHaveBeenCalled();
    expect(exitPointerLock).not.toHaveBeenCalled();
  });

  it('does nothing when the stage is not in fullscreen', async () => {
    const view = await openViewer();
    moveTo(view, { state: 'ended' });
    expect(exitFullscreen).not.toHaveBeenCalled();
    expect(exitPointerLock).not.toHaveBeenCalled();
  });
});
