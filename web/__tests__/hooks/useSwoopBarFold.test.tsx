import { act, renderHook } from '@testing-library/react';
import { swoopBarFold, useSwoopBarFold } from '@/hooks/useSwoopBarFold';
import { useSwoopCompactBar } from '@/hooks/useSwoopCompactBar';

jest.mock('@/hooks/useSwoopCompactBar', () => ({ useSwoopCompactBar: jest.fn(() => false) }));

const compactBar = useSwoopCompactBar as jest.MockedFunction<typeof useSwoopCompactBar>;

const top = (length: number, tabs: number, mac = false) => swoopBarFold({ length, tabs, mac, side: false });
const side = (length: number, tabs: number, mac = false) => swoopBarFold({ length, tabs, mac, side: true });

const WIDTHS = [700, 800, 900, 1000, 1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000];

// the fold at each of WIDTHS, one row per tab count from 0 to 8
const WINDOWS_TABLE = [
  '10000000000000',
  '11000000000000',
  '11100000000000',
  '21110000000000',
  '22111000000000',
  '22211100000000',
  '22221110000000',
  '22222111100000',
  '22222211110000',
];
const MAC_TABLE = [
  '00000000000000',
  '10000000000000',
  '11000000000000',
  '11100000000000',
  '21110000000000',
  '22111000000000',
  '22211100000000',
  '22221111000000',
  '22222111100000',
];

function setWindow(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}

describe('swoopBarFold on a top bar', () => {
  it.each([
    ['windows or linux', false, WINDOWS_TABLE],
    ['a mac', true, MAC_TABLE],
  ])('folds by tab count and width on %s', (_name, mac, table) => {
    table.forEach((row, tabs) => {
      expect(WIDTHS.map((width) => top(width, tabs, mac).fold).join('')).toBe(row);
    });
  });

  it.each([false, true])('never falls as tabs are added or the window narrows (mac %s)', (mac) => {
    const falls: string[] = [];
    for (let length = 2400; length > 600; length--) {
      for (let tabs = 0; tabs <= 10; tabs++) {
        const fold = top(length, tabs, mac).fold;
        if (top(length, tabs + 1, mac).fold < fold || top(length - 1, tabs, mac).fold < fold) falls.push(`${length}/${tabs}`);
      }
    }
    expect(falls).toEqual([]);
  });

  // three tabs: need(112) = 344, need(96) = 296
  it('meets each threshold to the px on windows or linux', () => {
    // 48 + 134 + 36 + 170 + (9*36 - 4) + 344
    expect(top(1052, 3).fold).toBe(0);
    expect(top(1051, 3).fold).toBe(1);
    // 48 + 134 + 36 + 170 + 32 + 296
    expect(top(716, 3).fold).toBe(1);
    expect(top(715, 3).fold).toBe(2);
    // 48 + 134 + 124 + 334 + 344
    expect(top(984, 3).menuInBar).toBe(true);
    expect(top(983, 3).menuInBar).toBe(false);
  });

  it('meets each threshold to the px on a mac', () => {
    // no mouse capture in its bar: 48 + 70 + 36 + 170 + (8*36 - 4) + 344
    expect(top(952, 3, true).fold).toBe(0);
    expect(top(951, 3, true).fold).toBe(1);
    expect(top(652, 3, true).fold).toBe(1);
    expect(top(651, 3, true).fold).toBe(2);
    expect(top(920, 3, true).menuInBar).toBe(true);
    expect(top(919, 3, true).menuInBar).toBe(false);
  });

  it('keeps the menu in the bar with no tabs at a usual width', () => {
    expect(top(1280, 0)).toEqual({ fold: 0, menuInBar: true });
  });
});

describe('swoopBarFold on a side bar', () => {
  // the bar's height less its gaps (24), its pb-3 (12) and the strip's inset (36, or 44 on a mac)
  it('meets each threshold to the px', () => {
    expect(side(942, 3).fold).toBe(0);
    expect(side(941, 3).fold).toBe(1);
    expect(side(606, 3).fold).toBe(1);
    expect(side(605, 3).fold).toBe(2);
    expect(side(914, 3, true).fold).toBe(0);
    expect(side(913, 3, true).fold).toBe(1);
    expect(side(614, 3, true).fold).toBe(1);
    expect(side(613, 3, true).fold).toBe(2);
  });

  // a 1280x720 window puts the bar on a side, and before tabs that bar held every control
  it('keeps the controls of a lone tab in the bar of a 720 px window', () => {
    expect([side(720, 1).fold, side(720, 1, true).fold]).toEqual([0, 0]);
    // 24 + 12 + 36 + 36 + 170 + (9*36 - 4) + 112
    expect(side(710, 1).fold).toBe(0);
    expect(side(709, 1).fold).toBe(1);
    // 24 + 12 + 44 + 36 + 170 + (8*36 - 4) + 112
    expect(side(682, 1, true).fold).toBe(0);
    expect(side(681, 1, true).fold).toBe(1);
  });

  it.each([false, true])('folds by height from 600 to 1400 and keeps menuInBar (mac %s)', (mac) => {
    const wrong: string[] = [];
    for (let height = 1400; height > 600; height--) {
      for (let tabs = 0; tabs <= 8; tabs++) {
        const { fold, menuInBar } = side(height, tabs, mac);
        if (!menuInBar || side(height, tabs + 1, mac).fold < fold || side(height - 1, tabs, mac).fold < fold) {
          wrong.push(`${height}/${tabs}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(side(1400, 2, mac).fold).toBe(0);
    expect(side(600, 8, mac).fold).toBe(2);
  });
});

describe('swoopBarFold before a measure', () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('gives fold 0 and the menu in the bar for a length of 0 (side %s, mac %s)', (onSide, mac) => {
    expect(swoopBarFold({ length: 0, tabs: 8, mac, side: onSide })).toEqual({ fold: 0, menuInBar: true });
  });
});

describe('useSwoopBarFold', () => {
  beforeEach(() => {
    compactBar.mockReturnValue(false);
    setWindow(1200, 800);
  });

  it('measures the window and follows a resize', () => {
    const { result } = renderHook(() => useSwoopBarFold({ tabs: 3, platform: 'windows', position: 'top' }));
    expect(result.current).toEqual({ fold: 0, menuInBar: true });
    act(() => {
      setWindow(900, 800);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual({ fold: 1, menuInBar: false });
    act(() => {
      setWindow(700, 800);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual({ fold: 2, menuInBar: false });
  });

  it('follows the tab count', () => {
    const { result, rerender } = renderHook(({ tabs }) => useSwoopBarFold({ tabs, platform: 'windows', position: 'top' }), {
      initialProps: { tabs: 1 },
    });
    expect(result.current.fold).toBe(0);
    rerender({ tabs: 8 });
    expect(result.current.fold).toBe(2);
  });

  it('folds a mac by its own bar: traffic lights for window buttons, and no mouse capture', () => {
    setWindow(1024, 800);
    expect(renderHook(() => useSwoopBarFold({ tabs: 3, platform: 'mac', position: 'top' })).result.current.fold).toBe(0);
    expect(renderHook(() => useSwoopBarFold({ tabs: 3, platform: 'windows', position: 'top' })).result.current.fold).toBe(1);
  });

  it('measures a side bar on the window height', () => {
    setWindow(1600, 700);
    const { result } = renderHook(() => useSwoopBarFold({ tabs: 3, platform: 'windows', position: 'right' }));
    expect(result.current).toEqual({ fold: 1, menuInBar: true });
    act(() => {
      setWindow(1600, 1000);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual({ fold: 0, menuInBar: true });
  });

  it('treats a side position below 768 px wide as a top bar, as the bar-side variants do', () => {
    setWindow(767, 1400);
    const { result } = renderHook(() => useSwoopBarFold({ tabs: 3, platform: 'windows', position: 'left' }));
    expect(result.current).toEqual(top(767, 3));
    expect(result.current.fold).toBe(1);
    act(() => {
      setWindow(768, 1400);
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toEqual(side(1400, 3));
  });

  it('keeps the compact bar on a phone or a touch screen', () => {
    compactBar.mockReturnValue(true);
    setWindow(2000, 1400);
    const { result } = renderHook(() => useSwoopBarFold({ tabs: 1, platform: null, position: 'top' }));
    expect(result.current).toEqual({ fold: 2, menuInBar: false });
  });

  it('stops listening once unmounted', () => {
    const remove = jest.spyOn(window, 'removeEventListener');
    const { unmount } = renderHook(() => useSwoopBarFold({ tabs: 1, platform: 'linux', position: 'top' }));
    unmount();
    expect(remove).toHaveBeenCalledWith('resize', expect.any(Function));
    remove.mockRestore();
  });
});
