/** @jest-environment node */
/**
 * teardown puts the operator's tray.pid back only while the file still holds
 * the pid the harness wrote. a tray the service respawned since owns it then,
 * and restoring over it hands the service a dead pid, so it relaunches a
 * duplicate tray every 30 s.
 */
import { shouldRestoreTrayPid } from '@/e2e/desktop-screenshots/harness';

describe('shouldRestoreTrayPid', () => {
  it('restores while the file still holds the pid the harness wrote', () => {
    expect(shouldRestoreTrayPid('4242', '4242')).toBe(true);
    expect(shouldRestoreTrayPid('4242\r\n', '4242')).toBe(true);
  });

  it("leaves the pid a respawned tray wrote", () => {
    expect(shouldRestoreTrayPid('5151', '4242')).toBe(false);
  });

  it('leaves the file when nothing was claimed or the file is gone', () => {
    expect(shouldRestoreTrayPid('4242', null)).toBe(false);
    expect(shouldRestoreTrayPid(null, '4242')).toBe(false);
  });
});
