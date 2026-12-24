/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * /admin/alerts is open to site admins, but its `platform` section (the activity
 * email card) is for superadmins only: absent for everyone else, and after
 * `built-in` and before `custom rules` for a superadmin. It stays mounted while a
 * site's rules load, or an address being typed into the card is lost. each
 * section's title sits above what it holds.
 */
import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { getDoc } from 'firebase/firestore';
import { TooltipProvider } from '@/components/ui/tooltip';
import AlertsPage from '@/app/admin/alerts/page';
import { SECTION_TITLE_CLASS } from '@/components/admin/Panel';

let mockIsSuperadmin = false;
jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'u1' },
    isSuperadmin: mockIsSuperadmin,
    userSites: ['site-a'],
    lastSiteId: 'site-a',
    updateLastSite: jest.fn(),
    userPreferences: { displayAlertsBannerDismissed: true },
    updateUserPreferences: jest.fn(),
  }),
}));

jest.mock('@/hooks/useFirestore', () => ({
  useSites: () => ({ sites: [{ id: 'site-a', name: 'site A', owner: 'u1' }] }),
}));

jest.mock('@/components/plan/UpgradeGate', () => ({
  UpgradeGate: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  usePlanGated: () => false,
}));

jest.mock('@/components/AlertEmailToggles', () => ({ AlertEmailToggles: () => <div>built-in toggles</div> }));
let mockCardMounts = 0;
jest.mock('@/components/admin/activity/ActivityEmailSettings', () => ({
  ActivityEmailSettings: function ActivityEmailSettings() {
    jest.requireActual<typeof React>('react').useEffect(() => {
      mockCardMounts++;
    }, []);
    return <div>activity email card</div>;
  },
}));

jest.mock('@/lib/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

jest.mock('@/lib/firebase', () => ({ db: {} }));
jest.mock('firebase/firestore', () => ({
  doc: jest.fn(),
  getDoc: jest.fn(async () => ({ exists: () => false, data: () => undefined })),
}));

const renderPage = () =>
  render(
    <TooltipProvider>
      <AlertsPage />
    </TooltipProvider>,
  );

it('shows a superadmin the platform section between built-in and custom rules', async () => {
  mockIsSuperadmin = true;
  renderPage();

  const platform = await screen.findByRole('heading', { name: /^platform/ });
  expect(platform).toHaveTextContent('platform · superadmins only');
  expect(screen.getByText('activity email card')).toBeInTheDocument();

  const order = [screen.getByText('built-in toggles'), platform, screen.getByRole('heading', { name: 'custom rules' })];
  order.slice(1).forEach((el, i) => {
    expect(order[i].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

it('keeps the card mounted while the site rules load', async () => {
  mockIsSuperadmin = true;
  mockCardMounts = 0;
  let land: () => void = () => {};
  (getDoc as jest.Mock).mockImplementationOnce(
    () => new Promise((resolve) => (land = () => resolve({ exists: () => false, data: () => undefined }))),
  );
  renderPage();

  expect(await screen.findByText('loading alert rules...')).toBeInTheDocument();
  expect(screen.getByText('activity email card')).toBeInTheDocument();
  await act(async () => land());

  expect(screen.queryByText('loading alert rules...')).not.toBeInTheDocument();
  expect(mockCardMounts).toBe(1);
});

it('hides it from a site admin', async () => {
  mockIsSuperadmin = false;
  renderPage();

  await screen.findByRole('heading', { name: 'custom rules' });
  expect(screen.queryByRole('heading', { name: /^platform/ })).not.toBeInTheDocument();
  expect(screen.queryByText('activity email card')).not.toBeInTheDocument();
});

// owner review 2026-11-28: the section titles read at the size of the settings under them
it("sets each section's title above what it holds, the empty rules state under custom rules", async () => {
  mockIsSuperadmin = true;
  // the empty state is a site that saved an empty list: one that never saved has the default rule
  (getDoc as jest.Mock).mockResolvedValueOnce({ exists: () => true, data: () => ({ rules: [] }) });
  renderPage();

  await screen.findByRole('heading', { name: /^platform/ });
  for (const name of [/^built-in/, /^platform/, 'custom rules']) {
    expect(screen.getByRole('heading', { level: 2, name })).toHaveClass(SECTION_TITLE_CLASS);
  }
  expect(await screen.findByRole('heading', { level: 3, name: 'no alert rules configured' })).toHaveClass(
    'text-base',
  );
});
