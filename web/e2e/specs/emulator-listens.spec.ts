/**
 * The suite's own plumbing: a closed browser context leaves no Firestore listen
 * targets in the emulator. Each one it keeps is matched against every later write, so
 * a run that leaks them slows to a crawl by its end (e2e/helpers/test.ts says why the
 * emulator keeps them and how the suite takes them back).
 *
 * Counted on the emulator's JVM with jcmd, which ships with the JDK it runs on.
 */

import { execSync } from 'node:child_process';
import { test, expect } from '../helpers/test';
import { E2E_BASE_URL } from '../helpers/emulator';
import { roleState } from '../helpers/roles';

function emulatorPid(): string {
  const port = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':').pop();
  const pid = execSync('jps -l', { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((line) => line.includes('cloud-firestore-emulator'))
    .map((line) => line.split(' ')[0])
    .find((candidate) =>
      new RegExp(`--port ${port}(\\s|$)`).test(execSync(`jcmd ${candidate} VM.command_line`, { encoding: 'utf8' })),
    );
  if (!pid) throw new Error(`no firestore emulator JVM listening on port ${port}`);
  return pid;
}

/** live listen targets: the histogram runs a full GC first, so released ones are gone */
function listenTargets(pid: string): number {
  const histogram = execSync(`jcmd ${pid} GC.class_histogram`, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const row = histogram.split(/\r?\n/).find((line) => /\.watch\.AutoValue_StreamTarget$/.test(line.trim()));
  return row ? Number(row.trim().split(/\s+/)[1]) : 0;
}

test('a closed browser context leaves no listen targets in the emulator', async ({ browser }) => {
  const pid = emulatorPid();
  const before = listenTargets(pid);

  for (let i = 0; i < 2; i++) {
    const context = await browser.newContext({ ...roleState('admin'), baseURL: E2E_BASE_URL });
    const page = await context.newPage();
    await page.goto('/dashboard');
    await expect(page.getByTestId('user-menu-trigger')).toBeVisible();
    // a second document in the same context: its first one's channel stays open too
    await page.reload();
    await expect(page.getByTestId('user-menu-trigger')).toBeVisible();
    // the count sees the open pages' targets, or the check below proves nothing
    if (i === 0) expect(listenTargets(pid)).toBeGreaterThan(before);
    await context.close();
  }

  expect(listenTargets(pid)).toBeLessThanOrEqual(before);
});
