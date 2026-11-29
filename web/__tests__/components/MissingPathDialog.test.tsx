/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * MissingPathDialog — the path warning after a save, and its folder browser.
 */

import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TooltipProvider } from '@/components/ui/tooltip';
import { MissingPathDialog } from '@/app/dashboard/components/MissingPathDialog';
import type { PathWarning } from '@/hooks/usePathCheck';
import { launchCopy } from '@/lib/launchCopy';
import type { PathAnswer } from '@/lib/pathCheck';

function warning(field: PathWarning['field']): PathWarning {
  return {
    machineId: 'kiosk-01',
    processId: 'proc-show',
    processName: 'show.exe',
    field,
    value: 'C:\\show\\gone',
    kind: 'missing',
    path: 'C:\\show\\gone',
    rest: '',
    nearest: 'C:\\show',
  };
}

const LISTING: PathAnswer = {
  status: 'folder',
  warning: null,
  path: 'C:\\show',
  rest: '',
  nearest: null,
  parent: 'C:\\',
  folders: ['media', 'old'],
  files: ['run.py', 'notes.txt'],
  truncated: false,
};

async function openBrowser(field: PathWarning['field']) {
  const user = userEvent.setup();
  render(
    <TooltipProvider>
      <MissingPathDialog
        warning={warning(field)}
        launch={launchCopy('windows')}
        onOk={jest.fn()}
        onPick={jest.fn(async () => {})}
        listFolder={jest.fn(async () => LISTING)}
      />
    </TooltipProvider>,
  );
  await user.click(screen.getByRole('button', { name: 'browse' }));
  const list = screen.getByRole('list', { name: 'folder entries' });
  await within(list).findByRole('button', { name: 'run.py' });
  return list;
}

describe('MissingPathDialog folder browser', () => {
  // the sweep itself is globals.css, which jsdom never loads: this pins the classes
  it('sweeps its folder and file rows on hover and keyboard focus like the app menus, not with a flat fill', async () => {
    const list = await openBrowser('file_path');

    const rows = within(list).getAllByRole('button');
    expect(rows.map((row) => row.textContent)).toEqual(['media', 'old', 'run.py', 'notes.txt']);
    for (const row of rows) {
      expect(row).toHaveClass('btn-sweep');
      expect(row.className).not.toMatch(/hover:bg-/);
    }
  });

  it('disables a file row when the field wants a folder', async () => {
    const list = await openBrowser('cwd');

    expect(within(list).getByRole('button', { name: 'media' })).toBeEnabled();
    // .btn-sweep runs only :not(:disabled), so a file row here never sweeps
    expect(within(list).getByRole('button', { name: 'run.py' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'use this folder' })).toBeEnabled();
  });
});
