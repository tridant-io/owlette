/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * SwoopPickerDisplays — a swoop picker card's displays, on one row whatever the
 * machine has: one display written out, two or more a count whose list opens
 * over the grid on hover, a click or a key, and from which a display that can
 * be told from the rest opens the machine on it.
 */

import React from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SwoopPickerDisplays } from '@/components/swoop/SwoopPickerDisplays';
import type { PickerDisplay } from '@/lib/swoop/pickerDisplays';

global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
window.HTMLElement.prototype.scrollIntoView = jest.fn();
window.HTMLElement.prototype.hasPointerCapture = jest.fn();
window.HTMLElement.prototype.releasePointerCapture = jest.fn();

const display = (patch: Partial<PickerDisplay> = {}): PickerDisplay => ({
  name: 'DELL P2415Q',
  width: 3840,
  height: 2160,
  hz: 60,
  primary: false,
  ...patch,
});
const PRIMARY = display({ primary: true });
const TURNED = display({ width: 2160, height: 3840 });

const row = () => screen.getByTestId('swoop-picker-displays-m1');
const list = () => screen.findByTestId('swoop-picker-display-list-m1');

afterEach(cleanup);

describe('SwoopPickerDisplays', () => {
  it('writes one display out: its size and rate, and nothing to open', () => {
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY]} onPick={jest.fn()} />);
    expect(row()).toHaveTextContent(/^3840×2160 @60$/);
    expect(row().tagName).toBe('P');
    expect(screen.queryByRole('button')).toBeNull();
    // a press on it falls through to the card under it
    expect(row()).toHaveClass('pointer-events-none');
  });

  it('says so where the machine reports no displays', () => {
    const { rerender } = render(<SwoopPickerDisplays machineId="m1" displays={null} />);
    expect(row()).toHaveTextContent(/^no display data$/);
    rerender(<SwoopPickerDisplays machineId="m1" displays={[]} />);
    expect(row()).toHaveTextContent(/^no display data$/);
  });

  it('keeps one row for any number of displays: two or more are a count', () => {
    const { rerender } = render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} />);
    expect(row()).toHaveTextContent(/^2 displays$/);
    rerender(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED, display(), display()]} />);
    expect(row()).toHaveTextContent(/^4 displays$/);
    expect(row()).toHaveClass('h-7');
    // only the count takes the pointer; the rest of the row is the card's
    expect(row().parentElement).toHaveClass('pointer-events-none', 'h-7');
    expect(row()).toHaveClass('pointer-events-auto');
  });

  it('opens the list on hover and closes it on leaving', async () => {
    const user = userEvent.setup();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} />);
    expect(screen.queryByTestId('swoop-picker-display-list-m1')).toBeNull();

    await user.hover(row());
    const menu = await list();
    expect(menu).toHaveTextContent('display 1 · primary');
    expect(menu).toHaveTextContent('DELL P2415Q · 3840×2160 @60');
    expect(menu).toHaveTextContent('display 2');
    expect(menu).toHaveTextContent('DELL P2415Q · 2160×3840 @60');

    await user.unhover(row());
    await waitFor(() => expect(screen.queryByTestId('swoop-picker-display-list-m1')).toBeNull());
  });

  it('stays open while the pointer crosses from the count into the list', async () => {
    const user = userEvent.setup();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} />);
    await user.hover(row());
    const menu = await list();
    await user.unhover(row());
    await user.hover(menu);
    // past the close delay
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByTestId('swoop-picker-display-list-m1')).toBeInTheDocument();
  });

  it('a click on the count opens the list, and never closes what hover opened', async () => {
    const user = userEvent.setup();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} />);
    await user.hover(row());
    await list();
    await user.click(row());
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByTestId('swoop-picker-display-list-m1')).toBeInTheDocument();
  });

  it('opens from the keyboard with enter, walks with the arrows and closes on escape', async () => {
    const user = userEvent.setup();
    const onPick = jest.fn();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} onPick={onPick} />);
    await user.tab();
    expect(row()).toHaveFocus();
    // focus alone opens nothing: tabbing through the cards must not trap in each one's list
    expect(screen.queryByTestId('swoop-picker-display-list-m1')).toBeNull();

    await user.keyboard('{Enter}');
    const menu = await list();
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(2);
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onPick).toHaveBeenCalledWith(TURNED);

    await user.keyboard('{Enter}');
    await list();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('swoop-picker-display-list-m1')).toBeNull());
    expect(row()).toHaveFocus();
  });

  it('opens the machine on the display that is picked', async () => {
    const user = userEvent.setup();
    const onPick = jest.fn();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} onPick={onPick} />);
    await user.click(row());
    const menu = await list();
    expect(menu).toHaveTextContent('open on a display');
    await user.click(within(menu).getByRole('menuitem', { name: /display 2/ }));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(TURNED);
  });

  it('does not offer displays that look the same, and says why', async () => {
    const user = userEvent.setup();
    const onPick = jest.fn();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, display(), display()]} onPick={onPick} />);
    await user.click(row());
    const menu = await list();
    const [first, second, third] = within(menu).getAllByRole('menuitem');
    expect(first).not.toHaveAttribute('aria-disabled');
    expect(second).toHaveAttribute('aria-disabled', 'true');
    expect(third).toHaveAttribute('aria-disabled', 'true');
    expect(menu).toHaveTextContent("displays that look the same can't be told apart from here");
    await user.click(second);
    expect(onPick).not.toHaveBeenCalled();
  });

  it('warns that a pick moves the picture when someone is already in the session', async () => {
    const user = userEvent.setup();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, TURNED]} onPick={jest.fn()} shared />);
    await user.click(row());
    expect(await list()).toHaveTextContent('switching moves the picture for everyone watching.');
  });

  it('is a plain list where the card cannot open its machine in control', async () => {
    const user = userEvent.setup();
    render(<SwoopPickerDisplays machineId="m1" displays={[PRIMARY, display(), display()]} shared />);
    await user.click(row());
    const menu = await list();
    expect(menu).toHaveTextContent(/^displays/);
    expect(within(menu).queryAllByRole('menuitem')).toHaveLength(0);
    expect(menu).toHaveTextContent('display 3');
    // nothing to pick, so nothing to explain or warn about
    expect(menu).not.toHaveTextContent('told apart');
    expect(menu).not.toHaveTextContent('everyone watching');
  });
});
