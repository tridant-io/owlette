/**
 * @jest-environment jsdom
 *
 * `useSwoopPictureBox` is where the overlays read the picture's box, and
 * `useSwoopView` is the one place that writes it. the box an overlay holds has
 * to be the one the picture was last laid out at, whatever order the browser
 * tells the two in: the phone keyboard's key row shrank the area, the picture
 * only moved inside it, and the drawn pointer stayed where the picture had been.
 *
 * jsdom lays nothing out, so the rects are set here, and ResizeObserver is
 * faked the way a browser runs it: observers hear in the order they were made,
 * and only of a target whose size changed.
 */

import { useRef } from 'react';
import { act, render, screen } from '@testing-library/react';
import { useSwoopPictureBox } from '@/hooks/useSwoopPictureBox';
import { useSwoopView } from '@/hooks/useSwoopView';
import type { SwoopSession } from '@/lib/swoop/features';

const STAGE = { left: 0, top: 48, width: 1300, height: 900 };
let area = { ...STAGE };

const rect = ({ left, top, width, height }: typeof STAGE): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;

/** a `ResizeObserver` and what it watches, with the size it last heard of each. */
interface Watch {
  callback: (entries: unknown[]) => void;
  seen: Map<Element, string>;
}
let watches: Watch[] = [];

const sizeOf = (target: Element): string => {
  if (target instanceof HTMLVideoElement) return `${target.style.width}x${target.style.height}`;
  return `${area.width}x${area.height}`;
};

/** a frame's worth of resize observations: each observer in the order it was made, until nothing changed size. */
function deliverResizes(): void {
  for (let pass = 0; pass < 4; pass += 1) {
    let delivered = false;
    for (const watch of watches) {
      const changed = [...watch.seen.keys()].filter((target) => watch.seen.get(target) !== sizeOf(target));
      if (changed.length === 0) continue;
      for (const target of changed) watch.seen.set(target, sizeOf(target));
      watch.callback(changed.map((target) => ({ target })));
      delivered = true;
    }
    if (!delivered) return;
  }
}

function Overlay({ session }: { session: SwoopSession | null }) {
  const box = useSwoopPictureBox(session);
  return <output data-testid="box">{box ? `${box.left},${box.top} ${box.width}x${box.height}` : 'none'}</output>;
}

/** the stage as the page builds it: the overlay inside, so its effects run before the stage's own. */
function Stage({ session }: { session: SwoopSession | null }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  useSwoopView({ videoRef, areaRef, session });
  return (
    <div data-testid="stage">
      <div ref={areaRef} data-testid="area">
        <video ref={videoRef} />
      </div>
      <Overlay session={session} />
    </div>
  );
}

beforeEach(() => {
  area = { ...STAGE };
  watches = [];
  (window as unknown as Record<string, unknown>).ResizeObserver = class {
    private readonly watch: Watch;
    constructor(callback: (entries: unknown[]) => void) {
      this.watch = { callback, seen: new Map() };
      watches.push(this.watch);
    }
    observe(target: Element) {
      this.watch.seen.set(target, sizeOf(target));
    }
    disconnect() {
      watches = watches.filter((watch) => watch !== this.watch);
    }
  };
  jest.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return rect(this.dataset.testid === 'area' ? area : STAGE);
  });
  // the picture's box is the video's own: where the area is, plus what the layout wrote on it
  jest.spyOn(HTMLVideoElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const { left, top, width, height } = this.style;
    return rect({
      left: area.left + parseFloat(left),
      top: area.top + parseFloat(top),
      width: parseFloat(width),
      height: parseFloat(height),
    });
  });
  jest.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockImplementation(() => 1280);
  jest.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockImplementation(() => 720);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).ResizeObserver;
});

/** a session over the rendered stage, mounted the way the page gets one: after the stage is already laid out. */
function mountWithSession() {
  const { container, rerender } = render(<Stage session={null} />);
  const video = container.querySelector('video')!;
  const session = {
    video,
    stage: screen.getByTestId('stage'),
    contentRect: () => video.getBoundingClientRect(),
    presenter: { invalidate: () => {} },
  } as unknown as SwoopSession;
  rerender(<Stage session={session} />);
  return screen.getByTestId('box');
}

describe('useSwoopPictureBox', () => {
  it('measures the picture where the stage laid it out', () => {
    const box = mountWithSession();
    // 1280x720 a little under the 1300x900 area: 1:1, centred, 90 px under the stage's top
    expect(box).toHaveTextContent('10,90 1280x720');
  });

  it("follows a picture that only moves when its area shrinks, as under the phone keyboard's key row", () => {
    const box = mountWithSession();

    // the key row's 45 px off the bottom: the picture keeps its size and sits 22 px higher
    area = { ...STAGE, height: 855 };
    act(deliverResizes);
    expect(box).toHaveTextContent('10,68 1280x720');

    // and back down when the row goes
    area = { ...STAGE };
    act(deliverResizes);
    expect(box).toHaveTextContent('10,90 1280x720');
  });
});
