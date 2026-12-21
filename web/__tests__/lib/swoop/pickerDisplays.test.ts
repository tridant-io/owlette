import {
  canPickDisplay,
  displayMode,
  encodeFirstDisplay,
  firstDisplayIndex,
  parseFirstDisplay,
  pickerDisplays,
  sessionAsk,
  type ProfileMonitor,
} from '@/lib/swoop/pickerDisplays';
import { pickerColumns } from '@/lib/swoop/pickerLayout';

const monitor = (patch: Partial<ProfileMonitor> = {}): ProfileMonitor => ({
  friendlyName: 'DELL P2415Q',
  resolution: { width: 3840, height: 2160 },
  refreshHz: 60,
  rotation: 0,
  primary: false,
  mirrorOf: null,
  ...patch,
});

describe('pickerDisplays', () => {
  it('reads a monitor at the size its picture is streamed: a rotated panel upright', () => {
    // TEC-A4D on 2026-12-08: a 4k primary and the same panel turned 270
    const displays = pickerDisplays([monitor({ primary: true }), monitor({ rotation: 270 })]);
    expect(displays).toEqual([
      { name: 'DELL P2415Q', width: 3840, height: 2160, hz: 60, primary: true },
      { name: 'DELL P2415Q', width: 2160, height: 3840, hz: 60, primary: false },
    ]);
  });

  it("keeps the agent's order, as the dashboard numbers displays", () => {
    const displays = pickerDisplays([monitor({ friendlyName: 'a' }), monitor({ friendlyName: 'b', primary: true })]);
    expect(displays.map((d) => d.name)).toEqual(['a', 'b']);
  });

  it('leaves out a mirror of another display and a monitor with no size', () => {
    const displays = pickerDisplays([
      monitor({ primary: true }),
      monitor({ mirrorOf: 'other' }),
      monitor({ resolution: { width: 0, height: 0 } }),
      monitor({ resolution: undefined }),
    ]);
    expect(displays).toHaveLength(1);
  });

  it('is empty for no monitors, and reads a missing name or rate as none', () => {
    expect(pickerDisplays(undefined)).toEqual([]);
    expect(pickerDisplays([monitor({ friendlyName: undefined, refreshHz: undefined })])).toEqual([
      { name: '', width: 3840, height: 2160, hz: 0, primary: false },
    ]);
  });
});

describe('displayMode', () => {
  it("writes a mode as the dashboard's display table does", () => {
    expect(displayMode({ width: 3840, height: 2160, hz: 60 })).toBe('3840×2160 @60');
    expect(displayMode({ width: 1920, height: 1080, hz: 0 })).toBe('1920×1080');
  });
});

describe('the display a card asks a session to open on', () => {
  const primary = { name: '', width: 3840, height: 2160, hz: 60, primary: true };
  const second = { ...primary, primary: false };
  const turned = { ...second, width: 2160, height: 3840 };

  it('two displays can always be told apart: one is the primary', () => {
    const all = [primary, second];
    expect(all.map((d) => canPickDisplay(d, all))).toEqual([true, true]);
  });

  it('identical displays beside each other cannot, so they are not offered', () => {
    // TEC-B4A on 2026-12-08: three 28E850 at 3840×2160
    const all = [primary, second, { ...second }];
    expect(all.map((d) => canPickDisplay(d, all))).toEqual([true, false, false]);
    expect(canPickDisplay(turned, [primary, second, turned])).toBe(true);
  });

  it('round-trips through the url', () => {
    expect(encodeFirstDisplay(primary)).toBe('3840x2160p');
    expect(encodeFirstDisplay(turned)).toBe('2160x3840');
    expect(parseFirstDisplay('3840x2160p')).toEqual({ width: 3840, height: 2160, primary: true });
    expect(parseFirstDisplay('2160x3840')).toEqual({ width: 2160, height: 3840, primary: false });
  });

  it('refuses anything that is not a size', () => {
    for (const bad of [null, undefined, '', '1', 'x', '0x0', '3840x', '3840x2160x', '3840x2160P', '-1x5', '1e3x5', '123456x1', ' 1x1']) {
      expect(parseFirstDisplay(bad)).toBeNull();
    }
  });

  it("finds the roster's one display of that size, by whether it is the primary", () => {
    const roster = [
      { index: 0, width: 3840, height: 2160, primary: true },
      { index: 1, width: 2160, height: 3840, primary: false },
      { index: 2, width: 3840, height: 2160, primary: false },
    ];
    expect(firstDisplayIndex({ width: 3840, height: 2160, primary: true }, roster)).toBe(0);
    expect(firstDisplayIndex({ width: 2160, height: 3840, primary: false }, roster)).toBe(1);
    expect(firstDisplayIndex({ width: 3840, height: 2160, primary: false }, roster)).toBe(2);
  });

  it('names none when several match or nothing does: never a guess', () => {
    const roster = [
      { index: 0, width: 3840, height: 2160, primary: true },
      { index: 1, width: 3840, height: 2160, primary: false },
      { index: 2, width: 3840, height: 2160, primary: false },
    ];
    expect(firstDisplayIndex({ width: 3840, height: 2160, primary: false }, roster)).toBeNull();
    expect(firstDisplayIndex({ width: 1920, height: 1080, primary: false }, roster)).toBeNull();
    expect(firstDisplayIndex({ width: 3840, height: 2160, primary: true }, [])).toBeNull();
  });
});

describe('sessionAsk', () => {
  const ask = (query: string) => sessionAsk((name) => new URLSearchParams(query).getAll(name));

  it('asks for control unless view=1, and for the display a card named', () => {
    expect(ask('')).toEqual({ control: true, firstDisplay: null });
    expect(ask('view=0')).toEqual({ control: true, firstDisplay: null });
    expect(ask('view=1&display=3840x2160p')).toEqual({ control: false, firstDisplay: { width: 3840, height: 2160, primary: true } });
    expect(ask('display=big')).toEqual({ control: true, firstDisplay: null });
  });

  it('reads a parameter given twice as not given, whatever its values', () => {
    expect(ask('view=1&view=1')).toEqual({ control: true, firstDisplay: null });
    expect(ask('display=3840x2160p&display=2160x3840')).toEqual({ control: true, firstDisplay: null });
  });
});

describe('pickerColumns', () => {
  it('a group that fits takes one row', () => {
    expect([1, 2, 3].map((count) => pickerColumns(count, 3))).toEqual([1, 2, 3]);
    expect(pickerColumns(5, 6)).toBe(5);
  });

  it('a bigger one takes rows as full as each other, never a row of one under a full row', () => {
    // where three fit: 2+2, 3+2, 3+3, 3+3+2 (8), 3 a row for 20
    expect([4, 5, 6, 8, 20].map((count) => pickerColumns(count, 3))).toEqual([2, 3, 3, 3, 3]);
    // where five fit: 3+3, 4+4, 5 by 4
    expect([6, 8, 20].map((count) => pickerColumns(count, 5))).toEqual([3, 4, 5]);
    // where two fit
    expect([3, 5, 20].map((count) => pickerColumns(count, 2))).toEqual([2, 2, 2]);
  });

  it('is never less than one', () => {
    expect(pickerColumns(0, 3)).toBe(1);
    expect(pickerColumns(4, 0)).toBe(1);
    expect(pickerColumns(7, 1)).toBe(1);
  });
});
