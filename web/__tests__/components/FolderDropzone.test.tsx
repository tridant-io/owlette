/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * firefox and safari have no showDirectoryPicker, so FolderDropzone's browse
 * controls are labels around hidden file inputs there, and Buttons in chromium.
 * the labels take the Buttons' classes, so both look and sweep alike, with no
 * flat hover fill or tinted border of their own.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { FolderDropzone } from '@/components/FolderDropzone';

const HOVER_OWN = /(?:^|[\s:])hover:(?:bg|border)-/;

async function chromiumButton(name: string) {
  const picker = window as unknown as { showDirectoryPicker?: unknown };
  picker.showDirectoryPicker = jest.fn();
  try {
    const { unmount } = render(<FolderDropzone onFilesReady={jest.fn()} />);
    // supportsFSA is set in an effect
    const classes = (await screen.findByRole('button', { name })).className.split(/\s+/);
    unmount();
    return classes;
  } finally {
    delete picker.showDirectoryPicker;
  }
}

function fallbackLabel(name: string, disabled = false) {
  const { unmount } = render(<FolderDropzone onFilesReady={jest.fn()} disabled={disabled} />);
  // the label names its hidden input
  expect(screen.getByLabelText(name)).toHaveAttribute('type', 'file');
  const classes = screen.getByText(name).closest('label')!.className.split(/\s+/);
  unmount();
  return classes;
}

describe('FolderDropzone browse fallback', () => {
  it.each(['browse folder', 'browse files'])('the %s label looks and sweeps as the chromium button does', async (name) => {
    const button = await chromiumButton(name);
    const label = fallbackLabel(name);
    expect(label).toContain('btn-sweep');
    expect(label).toEqual(expect.arrayContaining(button));
    expect(label.filter((token) => HOVER_OWN.test(token))).toEqual([]);
  });

  // a label never matches :disabled, so the sweep's :not(:disabled) does not stop it
  it('a disabled label takes no pointer, so it does not sweep', () => {
    expect(fallbackLabel('browse folder', true)).toEqual(expect.arrayContaining(['pointer-events-none', 'opacity-50']));
  });
});
