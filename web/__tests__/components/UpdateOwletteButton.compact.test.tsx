/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * UpdateOwletteButton's compact form, which the dashboard's machines heading
 * uses: below sm only the icon and the count show, so the button carries its
 * name in aria-label. Without `compact` it renders as it does on deployments.
 * Sending the update says so in lowercase.
 */

import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UpdateOwletteButton } from '@/components/UpdateOwletteButton';
import type { Machine } from '@/hooks/useFirestore';
import { toast } from '@/lib/toast';

const OUTDATED = { machineId: 'kiosk-1', online: true } as Machine;
const mockUpdateMachines = jest.fn().mockResolvedValue([]);

jest.mock('@/hooks/useOwletteUpdates', () => ({
  useOwletteUpdates: () => ({
    outdatedMachines: [OUTDATED],
    latestVersion: '4.1.7',
    totalMachinesNeedingUpdate: 1,
    isLoading: false,
    updateMachines: mockUpdateMachines,
    updatingMachines: new Set(),
    cancelUpdate: jest.fn(),
    staleMachines: new Set(),
  }),
}));

jest.mock('@/lib/toast', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

describe('UpdateOwletteButton', () => {
  it('compact: names itself, and hides the words below sm while the count stays', () => {
    render(<UpdateOwletteButton siteId="site-A" machines={[OUTDATED]} compact />);

    const button = screen.getByRole('button', { name: 'update owlette to v4.1.7' });
    expect(screen.getByText('update owlette')).toHaveClass('hidden', 'sm:inline-flex');
    expect(screen.getByText('to v4.1.7')).toHaveClass('hidden', 'sm:inline-flex');
    expect(button).toHaveTextContent('1');
  });

  it('full: the words carry the name, always shown', () => {
    render(<UpdateOwletteButton siteId="site-A" machines={[OUTDATED]} />);

    const button = screen.getByRole('button', { name: /update owlette/ });
    expect(button).not.toHaveAttribute('aria-label');
    expect(screen.getByText('update owlette')).not.toHaveClass('hidden');
    expect(screen.getByText('to v4.1.7')).not.toHaveClass('hidden');
  });

  it('sending the update says so in lowercase', async () => {
    render(<UpdateOwletteButton siteId="site-A" machines={[OUTDATED]} />);

    fireEvent.click(screen.getByRole('button', { name: /update owlette/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'update 1 machine' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('update sent to 1 machine(s)', expect.objectContaining({
      description: 'the owlette service restarts automatically after updating',
    })));
    expect(mockUpdateMachines).toHaveBeenCalledWith('site-A', ['kiosk-1']);
  });
});
