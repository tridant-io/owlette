import { hiddenButtonRow, isPhoneChrome } from '@/lib/swoop/phoneViewport';

// read in chrome 159 on android 14 with the keyboard up, 2026-12-30: a 915 px
// screen, a 24 px status bar and, with swipe navigation, a 24 px strip below
const SCREEN = { top: 24, bottom: 891 };

describe('hiddenButtonRow', () => {
  it.each([
    ['the button row, address bar at the bottom', { ...SCREEN, pageTop: 24, pageHeight: 789 }, 48],
    ['the button row, address bar at the top', { ...SCREEN, pageTop: 80, pageHeight: 754 }, 56],
    ['no button row, address bar at the bottom', { ...SCREEN, pageTop: 24, pageHeight: 837 }, 0],
    ['no button row, address bar at the top', { ...SCREEN, pageTop: 80, pageHeight: 810 }, 0],
    ['no navigation strip either', { top: 24, bottom: 915, pageTop: 24, pageHeight: 861 }, 0],
    ['a taller status bar', { top: 50, bottom: 891, pageTop: 50, pageHeight: 756 }, 56],
    ['half of a split screen', { ...SCREEN, pageTop: 24, pageHeight: 380 }, 0],
    ['fullscreen', { ...SCREEN, pageTop: 0, pageHeight: 915 }, 0],
  ])('%s', (_name, screen, height) => {
    expect(hiddenButtonRow(screen)).toBe(height);
  });
});

describe('isPhoneChrome', () => {
  const hints = (mobile: boolean, ...brands: string[]) => ({
    userAgentData: { mobile, brands: brands.map((brand) => ({ brand })) },
  });

  it('is chrome on a phone, and nothing built on it', () => {
    expect(isPhoneChrome(hints(true, 'Chromium', 'Google Chrome'))).toBe(true);
    expect(isPhoneChrome(hints(false, 'Chromium', 'Google Chrome'))).toBe(false);
    expect(isPhoneChrome(hints(true, 'Chromium', 'Microsoft Edge'))).toBe(false);
    expect(isPhoneChrome({})).toBe(false);
  });
});
