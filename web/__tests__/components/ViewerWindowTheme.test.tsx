/**
 * @jest-environment jsdom
 *
 * in owlette swoop the page hands its theme to its window, whose edge the app
 * then colours to match (desktop/viewer/src/edge_windows.rs); 'system' hands
 * back none, so the window follows the os as the page does.
 */
import React from 'react';
import { render } from '@testing-library/react';
import { ViewerWindowTheme } from '@/components/swoop/ViewerWindowTheme';

let currentTheme: string | undefined;
jest.mock('next-themes', () => ({
  useTheme: () => ({ theme: currentTheme }),
}));

type TauriHolder = { __TAURI__?: unknown };

/** a stand-in for the app's `window.__TAURI__`, recording what the page asks of its window. */
function fakeBridge() {
  const setTheme = jest.fn(() => Promise.resolve());
  (window as TauriHolder).__TAURI__ = { window: { getCurrentWindow: () => ({ label: 'main', setTheme }) } };
  return setTheme;
}

afterEach(() => {
  delete (window as TauriHolder).__TAURI__;
  currentTheme = undefined;
});

describe('ViewerWindowTheme', () => {
  it.each([
    ['dark', 'dark'],
    ['light', 'light'],
    ['system', null],
  ])('hands the window %s as %s', (choice, expected) => {
    const setTheme = fakeBridge();
    currentTheme = choice;
    render(<ViewerWindowTheme />);
    expect(setTheme).toHaveBeenCalledTimes(1);
    expect(setTheme).toHaveBeenCalledWith(expected);
  });

  it('follows a change of theme', () => {
    const setTheme = fakeBridge();
    currentTheme = 'light';
    const { rerender } = render(<ViewerWindowTheme />);
    currentTheme = 'system';
    rerender(<ViewerWindowTheme />);
    expect(setTheme.mock.calls).toEqual([['light'], [null]]);
  });

  it('waits for next-themes to know the theme', () => {
    const setTheme = fakeBridge();
    render(<ViewerWindowTheme />);
    expect(setTheme).not.toHaveBeenCalled();
  });

  it('does nothing in a browser', () => {
    currentTheme = 'dark';
    expect(() => render(<ViewerWindowTheme />)).not.toThrow();
  });
});
