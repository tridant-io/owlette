/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * one session's view, as the session page renders it in a browser and the
 * tabs host renders it once per session tab in owlette swoop. a view behind
 * another tab keeps its session but touches nothing the whole page shares: the
 * bar's side, the picture's shape, fullscreen, the step-up dialog. the session
 * hook is a stand-in, so each state is set directly.
 */

import { createRef } from 'react';
import { act, render, screen } from '@testing-library/react';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { SwoopSessionState, SwoopStats } from '@/hooks/useSwoopSession';
import { applyBarPosition, clearPictureAspect, setPictureAspect } from '@/lib/swoop/barPosition';
import { SwoopSessionView } from '@/components/swoop/SwoopSessionView';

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

jest.mock('@/hooks/useMachineDisplays', () => ({ useMachineDisplays: () => null }));

jest.mock('@/lib/swoop/barPosition', () => ({
  ...jest.requireActual('@/lib/swoop/barPosition'),
  applyBarPosition: jest.fn(),
  clearPictureAspect: jest.fn(),
  setPictureAspect: jest.fn(),
}));

const mockView: { state: SwoopSessionState; retryIn: number | null; error: string | null } = {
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
const mockStageRef = createRef<HTMLDivElement>();
const mockStepUp = { required: false, enrolled: true, factors: { totp: true, passkeys: 0 }, submitProof: jest.fn(), cancel: jest.fn() };
const mockAsked = jest.fn();
const mockEnd = jest.fn();
// a ref per view, as the hook makes one per mount
let mockVideoRef = createRef<HTMLVideoElement>();
jest.mock('@/hooks/useSwoopSession', () => ({
  useSwoopSession: (...asked: unknown[]) => (mockAsked(...asked), {
    ...mockView,
    stats: mockStats,
    session: null,
    videoRef: mockVideoRef,
    canvasRef: { current: null },
    stageRef: mockStageRef,
    stepUp: mockStepUp,
    end: mockEnd,
    reconnect: jest.fn(),
    noPath: null,
  }),
}));

const applyBar = applyBarPosition as jest.Mock;
const setAspect = setPictureAspect as jest.Mock;
const clearAspect = clearPictureAspect as jest.Mock;

type ViewProps = Partial<React.ComponentProps<typeof SwoopSessionView>>;
const view = (props: ViewProps = {}) => (
  <TooltipProvider>
    <SwoopSessionView siteId="site-1" machineId="machine-1" control {...props} />
  </TooltipProvider>
);

// in an async act, so the quality menu's codec probe settles inside it
async function open(props: ViewProps = {}) {
  const rendered = await act(async () => render(view(props)));
  return { ...rendered, update: (next: ViewProps) => act(() => rendered.rerender(view(next))) };
}

function videoOfSize(width: number, height: number) {
  const video = mockVideoRef.current!;
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: width });
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: height });
  return video;
}

beforeEach(() => {
  mockVideoRef = createRef<HTMLVideoElement>();
  Object.assign(mockView, { state: 'connected', retryIn: null, error: null });
  mockStepUp.required = false;
  Object.assign(mockStats, { linkUp: true, signal: 'open', feedback: null });
  mockAsked.mockClear();
  mockEnd.mockClear();
  applyBar.mockClear();
  setAspect.mockClear();
  clearAspect.mockClear();
});

it('renders the bar and the picture in one main', async () => {
  await open();
  const main = screen.getByRole('main');
  expect(main).toContainElement(screen.getByTestId('session-bar'));
  expect(main).toContainElement(screen.getByTestId('swoop-stage'));
});

it('asks the session for its machine, whether to control, whether it is in front and where it starts', async () => {
  const firstDisplay = { width: 2560, height: 1440, primary: false };
  await open({ control: false, active: false, firstDisplay });
  expect(mockAsked).toHaveBeenLastCalledWith('site-1', 'machine-1', { control: false, active: false, firstDisplay });
});

it('is in front unless told otherwise', async () => {
  await open();
  expect(mockAsked).toHaveBeenLastCalledWith('site-1', 'machine-1', { control: true, active: true });
});

describe('the step-up dialog', () => {
  it('opens in front', async () => {
    mockStepUp.required = true;
    await open();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('waits behind another tab, and opens once the tab comes to front', async () => {
    mockStepUp.required = true;
    const { update } = await open({ active: false });
    expect(screen.queryByRole('dialog')).toBeNull();
    update({ active: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});

describe("the bar's side and the picture's shape", () => {
  it('in front, follow the window and the picture', async () => {
    await open();
    applyBar.mockClear();
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(applyBar).toHaveBeenCalledTimes(1);

    const video = videoOfSize(1920, 1200);
    act(() => {
      video.dispatchEvent(new Event('resize'));
    });
    expect(setAspect).toHaveBeenCalledWith(1920, 1200);
  });

  it('behind another tab, are left alone', async () => {
    await open({ active: false });
    act(() => {
      window.dispatchEvent(new Event('resize'));
      videoOfSize(1920, 1200).dispatchEvent(new Event('resize'));
    });
    expect(applyBar).not.toHaveBeenCalled();
    expect(setAspect).not.toHaveBeenCalled();
    expect(clearAspect).not.toHaveBeenCalled();
  });

  it("brought to front, take this tab's picture", async () => {
    const { update } = await open({ active: false });
    videoOfSize(1280, 1024);
    update({ active: true });
    expect(setAspect).toHaveBeenCalledWith(1280, 1024);
    expect(clearAspect).not.toHaveBeenCalled();
  });

  it("brought to front before the picture has a size, give up the last tab's shape", async () => {
    const { update } = await open({ active: false });
    update({ active: true });
    expect(setAspect).not.toHaveBeenCalled();
    expect(clearAspect).toHaveBeenCalledTimes(1);
  });

  it('a tab sent behind stops following', async () => {
    const { update } = await open();
    update({ active: false });
    applyBar.mockClear();
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(applyBar).not.toHaveBeenCalled();
  });
});

it('brought to front connected, the picture takes the keyboard', async () => {
  const { update } = await open({ active: false });
  expect(screen.getByTestId('swoop-stage')).not.toHaveFocus();
  update({ active: true });
  expect(screen.getByTestId('swoop-stage')).toHaveFocus();
});

describe('fullscreen when the session ends', () => {
  let exitFullscreen: jest.Mock;
  let exitPointerLock: jest.Mock;

  beforeEach(() => {
    exitFullscreen = jest.fn(() => Promise.resolve());
    exitPointerLock = jest.fn();
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exitFullscreen });
    Object.defineProperty(document, 'exitPointerLock', { configurable: true, value: exitPointerLock });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => document.body });
  });

  afterEach(() => {
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => null });
    delete (document as { exitFullscreen?: unknown }).exitFullscreen;
    delete (document as { exitPointerLock?: unknown }).exitPointerLock;
  });

  it('in front, is given back', async () => {
    const { update } = await open();
    mockView.state = 'ended';
    update({});
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(exitPointerLock).toHaveBeenCalledTimes(1);
  });

  it('behind another tab, is left alone', async () => {
    const { update } = await open({ active: false });
    mockView.state = 'ended';
    update({ active: false });
    mockView.state = 'error';
    update({ active: false });
    expect(exitFullscreen).not.toHaveBeenCalled();
    expect(exitPointerLock).not.toHaveBeenCalled();
  });
});

describe('as a session tab', () => {
  it('heads its bar with the lead in place of the way back and the name', async () => {
    await open({ lead: <span data-testid="lead">tabs</span> });
    expect(screen.getByTestId('session-bar')).toContainElement(screen.getByTestId('lead'));
    expect(screen.queryByRole('link', { name: 'back to dashboard' })).toBeNull();
  });

  it('folds its controls as the tabs host says', async () => {
    await open({ lead: <span>tabs</span>, fold: 1 });
    expect(screen.queryByRole('button', { name: 'end session' })).toBeNull();
    expect(screen.getByRole('button', { name: 'session controls' })).toBeInTheDocument();
  });

  it("the bar's end session asks the tabs host to close the tab, and does not end the session itself", async () => {
    const onClose = jest.fn();
    await open({ onClose });
    act(() => screen.getByRole('button', { name: 'end session' }).click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockEnd).not.toHaveBeenCalled();
  });

  it("without a host, the bar's end session ends the session", async () => {
    await open();
    act(() => screen.getByRole('button', { name: 'end session' }).click());
    expect(mockEnd).toHaveBeenCalledTimes(1);
  });

  it("hands the tabs host the session's own end on its ref", async () => {
    const ref = createRef<{ end(): void }>();
    await open({ ref });
    act(() => ref.current!.end());
    expect(mockEnd).toHaveBeenCalledTimes(1);
  });

  describe('tells the tabs host how its session stands', () => {
    const statusAfter = async (next: Partial<typeof mockView>, before?: () => void) => {
      const onStatus = jest.fn();
      Object.assign(mockView, next);
      before?.();
      await open({ onStatus });
      return onStatus;
    };

    it('connected', async () => {
      const onStatus = await statusAfter({ state: 'connected' });
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'connected', poor: false, needsYou: false });
    });

    it('connected over a poor link', async () => {
      const onStatus = await statusAfter({ state: 'connected' }, () => {
        mockStats.linkUp = false;
      });
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'connected', poor: true, needsYou: false });
    });

    it('connecting, and never poor before it is connected', async () => {
      const onStatus = await statusAfter({ state: 'connecting' }, () => {
        mockStats.linkUp = false;
      });
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'connecting', poor: false, needsYou: false });
    });

    it('waiting on a second factor', async () => {
      const onStatus = await statusAfter({ state: 'authorizing' as SwoopSessionState }, () => {
        mockStepUp.required = true;
      });
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'connecting', poor: false, needsYou: true });
    });

    it('counting down to a reconnect is connecting', async () => {
      const onStatus = await statusAfter({ state: 'ended', retryIn: 3 });
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'connecting', poor: false, needsYou: false });
    });

    it('ended, and failed', async () => {
      const ended = await statusAfter({ state: 'ended' });
      expect(ended).toHaveBeenLastCalledWith({ phase: 'ended', poor: false, needsYou: false });
      const failed = await statusAfter({ state: 'error', error: 'this machine did not answer.' });
      expect(failed).toHaveBeenLastCalledWith({ phase: 'ended', poor: false, needsYou: false });
    });

    it('only when it changes', async () => {
      const onStatus = jest.fn();
      const { update } = await open({ onStatus });
      expect(onStatus).toHaveBeenCalledTimes(1);
      update({ onStatus, active: false });
      expect(onStatus).toHaveBeenCalledTimes(1);
      mockView.state = 'ended';
      update({ onStatus, active: false });
      expect(onStatus).toHaveBeenCalledTimes(2);
      expect(onStatus).toHaveBeenLastCalledWith({ phase: 'ended', poor: false, needsYou: false });
    });
  });
});
