/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * TransferOwnershipDialog, the confirm step of a transfer: a billed site's
 * billing stops at the end of its period (adr 0018), and the dialog says so
 * only when the site is billed.
 */
import { render, screen } from '@testing-library/react';
import { TransferOwnershipDialog } from '@/components/admin/sites/TransferOwnershipDialog';
import type { SiteMember } from '@/hooks/useSiteMembers';

jest.mock('@/lib/toast', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

const ADA: SiteMember = {
  uid: 'u-ada',
  email: 'ada@example.com',
  displayName: 'ada lin',
  role: 'admin',
  globalRole: 'user',
  swoop: null,
  machineIds: null,
};

const BILLING_LINE = 'its billing stops at the end of the period, and the new owner chooses its plan again.';

function renderDialog(billed: boolean) {
  render(
    <TransferOwnershipDialog
      member={ADA}
      outgoingOwner={null}
      billed={billed}
      transferOwnership={jest.fn()}
      onOpenChange={jest.fn()}
    />,
  );
  return screen.getByRole('dialog', { name: 'transfer ownership' });
}

it("says a billed site's billing stops at the end of the period", () => {
  expect(renderDialog(true)).toHaveTextContent(BILLING_LINE);
});

it('says nothing of billing on a site nobody pays for', () => {
  expect(renderDialog(false)).not.toHaveTextContent(/billing/);
});
