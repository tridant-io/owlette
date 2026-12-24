/**
 * @jest-environment jsdom
 */

/**
 * the session tabs in an owlette swoop window's bar: a tab per session, named
 * after its machine, the tab in front marked, a ✕ that ends the session (or
 * closes an ended tab), and the `+` to the main menu, which becomes a chip
 * while the main menu is in front.
 */

import React from 'react';
import { readFileSync } from 'fs';
import path from 'path';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SwoopTabStrip } from '@/components/swoop/SwoopTabStrip';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { SwoopTabStatus } from '@/lib/swoop/tabs';

afterEach(cleanup);

const status = (phase: SwoopTabStatus['phase'], more: Partial<SwoopTabStatus> = {}): SwoopTabStatus => ({
  phase,
  poor: false,
  needsYou: false,
  ...more,
});

const TABS = [
  { key: 'site-a/TEC-A4D', machineId: 'TEC-A4D', status: status('connected') },
  { key: 'site-a/TEC-B4A', machineId: 'TEC-B4A', status: status('connected', { poor: true }) },
  { key: 'site-b/KIOSK-1', machineId: 'KIOSK-1', status: status('ended') },
  { key: 'site-b/KIOSK-2', machineId: 'KIOSK-2' },
];

function renderStrip(front: string | null = 'site-a/TEC-A4D', tabs = TABS) {
  const onSelect = jest.fn();
  const onClose = jest.fn();
  const onMove = jest.fn();
  const onMenu = jest.fn();
  render(
    <TooltipProvider delayDuration={0}>
      <SwoopTabStrip tabs={tabs} front={front} onSelect={onSelect} onClose={onClose} onMove={onMove} onMenu={onMenu} />
    </TooltipProvider>,
  );
  return { onSelect, onClose, onMove, onMenu };
}

/** a tab's own button, by the machine it is named after. */
const tabButton = (machine: string) => screen.getByRole('button', { name: new RegExp(`^${machine}$`) });
const boxOf = (machine: string) => tabButton(machine).closest('[data-testid="session-tab"]') as HTMLElement;

describe('SwoopTabStrip', () => {
  it('is a nav of the tabs in order, the tab in front marked as the current page', () => {
    renderStrip();
    const nav = screen.getByRole('navigation', { name: 'sessions' });
    const boxes = within(nav).getAllByTestId('session-tab');
    expect(boxes.map((box) => box.dataset.key)).toEqual(TABS.map((tab) => tab.key));
    expect(boxes.map((box) => box.dataset.phase)).toEqual(['connected', 'connected', 'ended', 'connecting']);
    expect(tabButton('TEC-A4D')).toHaveAttribute('aria-current', 'page');
    for (const machine of ['TEC-B4A', 'KIOSK-1', 'KIOSK-2']) expect(tabButton(machine)).not.toHaveAttribute('aria-current');
  });

  it('names each tab after its machine, with how its session stands in the title', () => {
    renderStrip();
    expect(tabButton('TEC-A4D')).toHaveAttribute('title', 'TEC-A4D');
    expect(tabButton('TEC-B4A')).toHaveAttribute('title', 'TEC-B4A · poor connection');
    expect(tabButton('KIOSK-1')).toHaveAttribute('title', 'KIOSK-1 · session ended');
    expect(tabButton('KIOSK-2')).toHaveAttribute('title', 'KIOSK-2 · connecting');
  });

  it('shows a spinner while connecting, a warning on a poor link or a session waiting on the person, the power-off on an ended one, and nothing when healthy', () => {
    renderStrip(null, [
      ...TABS,
      { key: 'site-c/LOBBY', machineId: 'LOBBY', status: status('connecting') },
      { key: 'site-c/WALL', machineId: 'WALL', status: status('connected', { needsYou: true }) },
      // a session asked for a second factor has not connected yet
      { key: 'site-c/DESK', machineId: 'DESK', status: status('connecting', { needsYou: true }) },
    ]);
    const icon = (machine: string) => tabButton(machine).querySelector('svg');
    expect(icon('TEC-A4D')).toBeNull();
    expect(icon('TEC-B4A')).toHaveClass('lucide-triangle-alert', 'text-warning', 'size-3.5');
    for (const machine of ['WALL', 'DESK']) expect(icon(machine)).toHaveClass('lucide-triangle-alert', 'text-warning');
    expect(icon('KIOSK-1')).toHaveClass('lucide-power-off');
    // no status yet reads as connecting
    for (const machine of ['KIOSK-2', 'LOBBY']) expect(icon(machine)).toHaveClass('animate-spin', 'size-3.5');
  });

  it('wears the pressed fill on the tab in front, which takes no sweep; the others sweep', () => {
    renderStrip();
    expect(boxOf('TEC-A4D')).toHaveClass('bg-accent');
    expect(tabButton('TEC-A4D')).toHaveClass('text-accent-foreground');
    expect(tabButton('TEC-A4D')).not.toHaveClass('btn-sweep');
    expect(boxOf('TEC-B4A')).not.toHaveClass('bg-accent');
    expect(tabButton('TEC-B4A')).toHaveClass('btn-sweep', 'text-muted-foreground');
  });

  it('keeps an ended tab muted even in front', () => {
    renderStrip('site-b/KIOSK-1');
    expect(boxOf('KIOSK-1')).toHaveClass('bg-accent');
    expect(tabButton('KIOSK-1')).toHaveClass('text-muted-foreground');
    expect(tabButton('KIOSK-1')).not.toHaveClass('text-accent-foreground');
  });

  it('brings a tab to front on a press, and does nothing for the tab already there', async () => {
    const { onSelect, onClose } = renderStrip();
    await userEvent.click(tabButton('TEC-B4A'));
    expect(onSelect).toHaveBeenCalledWith('site-a/TEC-B4A');
    onSelect.mockClear();
    await userEvent.click(tabButton('TEC-A4D'));
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes a tab on a middle click, and only on the middle button', () => {
    const { onSelect, onClose } = renderStrip();
    fireEvent(tabButton('TEC-B4A'), new MouseEvent('auxclick', { bubbles: true, button: 2 }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent(tabButton('TEC-B4A'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(onClose).toHaveBeenCalledWith('site-a/TEC-B4A');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('ends a live session from its ✕, and only closes an ended tab, never selecting either', async () => {
    const { onSelect, onClose } = renderStrip();
    const end = screen.getByRole('button', { name: 'end session on TEC-B4A' });
    expect(boxOf('TEC-B4A')).toContainElement(end);
    // siblings, never one button inside the other
    expect(tabButton('TEC-B4A')).not.toContainElement(end);
    expect(end).toHaveClass('size-5');
    await userEvent.click(end);
    expect(onClose).toHaveBeenCalledWith('site-a/TEC-B4A');

    const close = screen.getByRole('button', { name: 'close KIOSK-1' });
    await userEvent.click(close);
    expect(onClose).toHaveBeenLastCalledWith('site-b/KIOSK-1');
    expect(onSelect).not.toHaveBeenCalled();
    // a connecting tab already holds a seat: its ✕ ends it
    expect(screen.getByRole('button', { name: 'end session on KIOSK-2' })).toBeInTheDocument();
  });

  it("names what a ✕ does in its tooltip: end session, or close tab", async () => {
    renderStrip();
    await userEvent.hover(screen.getByRole('button', { name: 'end session on TEC-A4D' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('end session');
    await userEvent.unhover(screen.getByRole('button', { name: 'end session on TEC-A4D' }));
    cleanup();

    renderStrip('site-b/KIOSK-1');
    await userEvent.hover(screen.getByRole('button', { name: 'close KIOSK-1' }));
    expect((await screen.findByRole('tooltip')).textContent).toBe('close tab');
  });

  it('shows the ✕ on the tab in front, and on the others only on hover or its own focus', () => {
    renderStrip();
    const chip = (name: string) => screen.getByRole('button', { name }).parentElement!;
    expect(chip('end session on TEC-A4D')).not.toHaveClass('opacity-0');
    expect(chip('end session on TEC-A4D')).not.toHaveClass('pointer-events-none');
    // hidden, it takes no presses meant for the tab under it
    expect(chip('end session on TEC-B4A')).toHaveClass(
      'opacity-0',
      'pointer-events-none',
      'group-hover/tab:opacity-100',
      'group-hover/tab:pointer-events-auto',
      'has-[:focus-visible]:opacity-100',
    );
  });

  it('opens the main menu from the +, after the tabs', async () => {
    const { onMenu, onSelect } = renderStrip();
    const plus = screen.getByRole('button', { name: 'new session' });
    const nav = screen.getByRole('navigation', { name: 'sessions' });
    expect(nav.lastElementChild).toContainElement(plus);
    await userEvent.click(plus);
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('puts a chip in the place of the + while the main menu is in front, and marks no tab', () => {
    renderStrip(null);
    expect(screen.queryByRole('button', { name: 'new session' })).toBeNull();
    const chip = screen.getByTestId('new-session-chip');
    expect(chip).toHaveTextContent(/^new session$/);
    expect(chip).toHaveAttribute('aria-current', 'page');
    expect(chip).toHaveClass('bg-accent', 'text-accent-foreground', 'shrink-0');
    expect(chip.querySelector('svg')).toHaveClass('lucide-plus');
    expect(screen.getByRole('navigation', { name: 'sessions' }).lastElementChild).toBe(chip);
    for (const tab of TABS) expect(tabButton(tab.machineId)).not.toHaveAttribute('aria-current');
  });

  it('runs down a side bar: a column, each name vertical as the machine name is there', () => {
    renderStrip();
    const row = screen.getByTestId('session-tabs');
    expect(row).toHaveClass('md:bar-side:flex-col', 'md:bar-side:overflow-y-auto');
    expect(boxOf('TEC-A4D')).toHaveClass('md:bar-side:flex-col');
    expect(screen.getByText('TEC-A4D')).toHaveClass('md:bar-side:[writing-mode:vertical-rl]', 'md:bar-left:rotate-180');
  });

  it('is 190 px along the bar by its size, which a row counts where it would not count a flex basis', () => {
    renderStrip();
    expect(boxOf('TEC-A4D')).toHaveClass('w-[190px]', 'min-w-24', 'md:bar-side:h-[190px]', 'md:bar-side:min-h-24', 'md:bar-side:w-8');
  });

  it('reads from the foot up a left bar, as its name does there: the status first, the ✕ at its head', () => {
    renderStrip();
    expect(tabButton('TEC-B4A')).toHaveClass('md:bar-side:flex-col', 'md:bar-left:flex-col-reverse', 'md:bar-left:pt-(--chip-room)', 'md:bar-left:pb-2.5');
    expect(screen.getByRole('button', { name: 'end session on TEC-B4A' }).parentElement).toHaveClass('md:bar-side:bottom-1.5', 'md:bar-left:top-1.5', 'md:bar-left:bottom-auto');
  });

  describe('when the tabs no longer fit', () => {
    /** the row as a browser lays it out: `width` px of `content` px, scrolled to `left`. */
    const layOut = (row: HTMLElement, { width, content, left }: { width: number; content: number; left: number }) => {
      let scrollLeft = left;
      Object.defineProperty(row, 'clientWidth', { configurable: true, value: width });
      Object.defineProperty(row, 'scrollWidth', { configurable: true, value: content });
      Object.defineProperty(row, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
          scrollLeft = Math.max(0, Math.min(value, content - width));
        },
      });
    };

    it('fades whichever end is cut', () => {
      renderStrip();
      const row = screen.getByTestId('session-tabs');
      expect(row.className).not.toContain('mask-image');

      layOut(row, { width: 300, content: 800, left: 0 });
      fireEvent.scroll(row);
      expect(row.className).toContain('[mask-image:');
      expect(row.style.getPropertyValue('--cut-start')).toBe('0px');
      expect(row.style.getPropertyValue('--cut-end')).toBe('28px');

      layOut(row, { width: 300, content: 800, left: 200 });
      fireEvent.scroll(row);
      expect(row.style.getPropertyValue('--cut-start')).toBe('28px');
      expect(row.style.getPropertyValue('--cut-end')).toBe('28px');

      layOut(row, { width: 300, content: 800, left: 500 });
      fireEvent.scroll(row);
      expect(row.style.getPropertyValue('--cut-start')).toBe('28px');
      expect(row.style.getPropertyValue('--cut-end')).toBe('0px');
    });

    it('scrolls sideways under a mouse wheel and keeps the wheel from the page, unless shift is held', () => {
      renderStrip();
      const row = screen.getByTestId('session-tabs');
      layOut(row, { width: 300, content: 800, left: 0 });
      // false: the event's default, the page scrolling under the bar, was prevented
      expect(fireEvent.wheel(row, { deltaY: 120 })).toBe(false);
      expect(row.scrollLeft).toBe(120);
      expect(fireEvent.wheel(row, { deltaY: 120, shiftKey: true })).toBe(true);
      expect(row.scrollLeft).toBe(120);
    });

    it('leaves the wheel to the page while every tab fits', () => {
      renderStrip();
      const row = screen.getByTestId('session-tabs');
      layOut(row, { width: 800, content: 800, left: 0 });
      expect(fireEvent.wheel(row, { deltaY: 120 })).toBe(true);
      expect(row.scrollLeft).toBe(0);
    });

    it('keeps the row where it was scrolled when another bar\'s copy of the strip becomes the one seen', () => {
      // two bars, as two session tabs draw them: the tab behind is laid out but hidden
      const bars = (front: string, shown: 'first' | 'second') => (
        <TooltipProvider delayDuration={0}>
          {(['first', 'second'] as const).map((bar) => (
            <div key={bar} style={{ visibility: bar === shown ? 'visible' : 'hidden' }}>
              <SwoopTabStrip tabs={TABS} front={front} onSelect={jest.fn()} onClose={jest.fn()} onMove={jest.fn()} onMenu={jest.fn()} />
            </div>
          ))}
        </TooltipProvider>
      );
      const { rerender } = render(bars('site-a/TEC-A4D', 'first'));
      const [first, second] = screen.getAllByTestId('session-tabs');
      layOut(first, { width: 300, content: 800, left: 0 });
      layOut(second, { width: 300, content: 800, left: 0 });
      // the tab that comes to front next is in view at either place
      const next = second.querySelector<HTMLElement>('[data-key="site-a/TEC-B4A"]')!;
      Object.defineProperty(next, 'offsetLeft', { configurable: true, value: 300 });
      Object.defineProperty(next, 'offsetWidth', { configurable: true, value: 100 });

      // the person scrolls the copy they see; the hidden one is left alone
      first.scrollLeft = 240;
      fireEvent.scroll(first);
      expect(second.scrollLeft).toBe(0);

      rerender(bars('site-a/TEC-B4A', 'second'));
      expect(second.scrollLeft).toBe(240);

      // back to the start, where the next test's strip begins
      second.scrollLeft = 0;
      fireEvent.scroll(second);
    });
  });

  describe('putting the tabs in another order', () => {
    const capture = jest.fn();
    beforeAll(() => {
      Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', { configurable: true, value: capture });
    });
    afterAll(() => {
      delete (HTMLElement.prototype as Partial<HTMLElement>).setPointerCapture;
    });
    beforeEach(() => capture.mockClear());

    /** four tabs of 100 px side by side, which jsdom does not lay out itself. */
    const layOut = () => {
      const row = screen.getByTestId('session-tabs');
      Object.defineProperty(row, 'clientWidth', { configurable: true, value: 400 });
      [...row.children].forEach((child, i) => {
        Object.defineProperty(child, 'offsetLeft', { configurable: true, value: i * 100 });
        Object.defineProperty(child, 'offsetWidth', { configurable: true, value: 100 });
        child.getBoundingClientRect = () => ({ left: i * 100, right: i * 100 + 100, top: 0, bottom: 32, width: 100, height: 32 }) as DOMRect;
      });
      return row;
    };
    // jsdom has no PointerEvent, and testing-library's stand-in drops the position
    const pointer = (el: Element, type: string, clientX: number, more: { button?: number; buttons?: number; pointerType?: string } = {}) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, buttons: 1, ...more });
      Object.defineProperties(event, { pointerId: { value: 7 }, pointerType: { value: more.pointerType ?? 'mouse' } });
      fireEvent(el, event);
    };

    it('drags a tab past half of its neighbour, following the pointer, and selects nothing', () => {
      const { onMove, onSelect } = renderStrip();
      const row = layOut();
      pointer(tabButton('TEC-B4A'), 'pointerdown', 150);
      pointer(row, 'pointermove', 190);
      expect(onMove).not.toHaveBeenCalled();
      expect(boxOf('TEC-B4A').style.translate).toBe('40px');
      expect(capture).toHaveBeenCalledWith(7);

      pointer(row, 'pointermove', 205);
      expect(onMove).toHaveBeenLastCalledWith('site-a/TEC-B4A', 2);
      pointer(row, 'pointermove', 95);
      expect(onMove).toHaveBeenLastCalledWith('site-a/TEC-B4A', 0);

      pointer(row, 'pointerup', 95, { buttons: 0 });
      expect(boxOf('TEC-B4A').style.translate).toBe('');
      // the click a browser sends after the drag belongs to the drag
      fireEvent.click(tabButton('TEC-B4A'), { detail: 1 });
      expect(onSelect).not.toHaveBeenCalled();
      // and the next one is the person's
      fireEvent.click(tabButton('TEC-B4A'), { detail: 1 });
      expect(onSelect).toHaveBeenCalledWith('site-a/TEC-B4A');
    });

    it('takes a press that barely moves as a press', () => {
      const { onMove, onSelect } = renderStrip();
      const row = layOut();
      pointer(tabButton('TEC-B4A'), 'pointerdown', 150);
      pointer(row, 'pointermove', 153);
      pointer(row, 'pointerup', 153, { buttons: 0 });
      fireEvent.click(tabButton('TEC-B4A'), { detail: 1 });
      expect(capture).not.toHaveBeenCalled();
      expect(onMove).not.toHaveBeenCalled();
      expect(onSelect).toHaveBeenCalledWith('site-a/TEC-B4A');
    });

    it('never drags from the ✕, by another button, or by a finger, which scrolls the row', () => {
      const { onMove } = renderStrip();
      const row = layOut();
      const tries: Array<[Element, { button?: number; pointerType?: string }]> = [
        [screen.getByRole('button', { name: 'end session on TEC-B4A' }), {}],
        [tabButton('TEC-B4A'), { button: 1 }],
        [tabButton('TEC-B4A'), { pointerType: 'touch' }],
      ];
      for (const [from, more] of tries) {
        pointer(from, 'pointerdown', 150, more);
        pointer(row, 'pointermove', 390, more);
        pointer(row, 'pointerup', 390, { ...more, buttons: 0 });
      }
      expect(onMove).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    });

    it('lets go of a tab whose button came up outside the window', () => {
      const { onMove } = renderStrip();
      const row = layOut();
      pointer(tabButton('TEC-B4A'), 'pointerdown', 150);
      pointer(row, 'pointermove', 390, { buttons: 0 });
      expect(onMove).not.toHaveBeenCalled();
    });

    it('moves a focused tab with shift and an arrow, and not past either end', () => {
      const { onMove, onSelect } = renderStrip();
      fireEvent.keyDown(tabButton('TEC-B4A'), { key: 'ArrowRight' });
      expect(onMove).not.toHaveBeenCalled();
      fireEvent.keyDown(tabButton('TEC-B4A'), { key: 'ArrowRight', shiftKey: true });
      expect(onMove).toHaveBeenLastCalledWith('site-a/TEC-B4A', 2);
      // down a side bar
      fireEvent.keyDown(tabButton('TEC-B4A'), { key: 'ArrowUp', shiftKey: true });
      expect(onMove).toHaveBeenLastCalledWith('site-a/TEC-B4A', 0);
      onMove.mockClear();
      fireEvent.keyDown(tabButton('TEC-A4D'), { key: 'ArrowLeft', shiftKey: true });
      fireEvent.keyDown(tabButton('KIOSK-2'), { key: 'ArrowRight', shiftKey: true });
      expect(onMove).not.toHaveBeenCalled();
      expect(onSelect).not.toHaveBeenCalled();
      expect(tabButton('TEC-B4A')).toHaveAttribute('aria-keyshortcuts', 'Shift+ArrowLeft Shift+ArrowRight');
    });
  });

  it('gives the ✕ a hover fill that shows on a filled tab: red where it ends a session, neutral where it closes a tab', () => {
    renderStrip();
    const end = screen.getByRole('button', { name: 'end session on TEC-A4D' });
    expect(end).toHaveClass('hover:bg-danger-solid', 'hover:text-danger-solid-foreground');
    const close = screen.getByRole('button', { name: 'close KIOSK-1' });
    expect(close).toHaveClass('hover:bg-foreground/25', 'hover:text-foreground');
    // a list row's fill, which a filled tab swallows
    for (const chip of [end, close]) expect(chip).not.toHaveClass('hover:bg-muted');
  });

  it('carries no per-instance hover fill: the sweep is the hover', () => {
    const source = readFileSync(path.join(__dirname, '..', '..', 'components', 'swoop', 'SwoopTabStrip.tsx'), 'utf8');
    expect(source).not.toMatch(/hover:bg-/);
  });
});
