/// <reference types="@testing-library/jest-dom" />
/**
 * @jest-environment jsdom
 *
 * account settings' new sheet of backup codes: the proof it asks for is one the
 * account holds and this page can run, a passkey prompt or a typed code, and
 * the sheet shows only once that proof has been taken.
 */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BackupCodesDialog } from '@/components/BackupCodesDialog';
import type { SecondFactorChoices } from '@/lib/secondFactors';

global.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

jest.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ user: { uid: 'u1', email: 'me@example.com' } }),
}));

const toastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { success: jest.fn(), error: (...args: unknown[]) => toastError(...args) },
}));

const sheet = Array.from({ length: 10 }, (_, i) => `CODE000${i}`);
const createBackupCodes = jest.fn();
const onClose = jest.fn();

function open(choices: Partial<SecondFactorChoices>, replaces = false) {
  render(
    <BackupCodesDialog
      open
      onClose={onClose}
      choices={{
        authenticatorCode: false,
        passkey: false,
        backupCode: false,
        passkeyElsewhere: false,
        passkeyHint: null,
        ...choices,
      }}
      replaces={replaces}
      createBackupCodes={createBackupCodes}
    />,
  );
  return userEvent.setup();
}

beforeEach(() => {
  jest.clearAllMocks();
  createBackupCodes.mockResolvedValue(sheet);
});

it('a passkey-only account with no codes confirms with its passkey and gets the sheet', async () => {
  const user = open({ passkey: true });

  expect(screen.queryByRole('textbox')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'confirm with passkey' }));

  // no proof argument: the hook runs the passkey prompt
  expect(createBackupCodes).toHaveBeenCalledWith(undefined);
  expect(await screen.findByText('these codes will only be shown once!')).toBeInTheDocument();
  expect(screen.getAllByTestId('backup-code').map((el) => el.textContent)).toEqual(sheet);

  await user.click(screen.getByRole('button', { name: 'done' }));
  expect(onClose).toHaveBeenCalled();
});

it('an authenticator account confirms with a code, or a backup code while one is left', async () => {
  const user = open({ authenticatorCode: true, backupCode: true }, true);

  expect(screen.queryByRole('button', { name: 'confirm with passkey' })).toBeNull();
  expect(screen.getByText(/the codes you have now stop working/)).toBeInTheDocument();

  await user.type(screen.getByLabelText('6-digit code'), '123456');
  await user.click(screen.getByRole('button', { name: 'create codes' }));
  expect(createBackupCodes).toHaveBeenCalledWith({ code: '123456', isBackupCode: false });
});

it('a passkey account on a page that cannot prompt confirms with a backup code', async () => {
  const user = open({ backupCode: true, passkeyElsewhere: true }, true);

  // a code as issued, 20 characters, goes through whole
  await user.type(screen.getByLabelText('backup code'), 'ABCDEF0123456789ABCD');
  await user.click(screen.getByRole('button', { name: 'create codes' }));
  expect(createBackupCodes).toHaveBeenCalledWith({ code: 'ABCDEF0123456789ABCD', isBackupCode: true });
});

it('a refused proof says why and shows no sheet', async () => {
  createBackupCodes.mockRejectedValue(new Error('invalid verification code'));
  const user = open({ authenticatorCode: true });

  await user.type(screen.getByLabelText('6-digit code'), '000000');
  await user.click(screen.getByRole('button', { name: 'create codes' }));

  await waitFor(() => expect(toastError).toHaveBeenCalledWith('invalid verification code'));
  expect(screen.queryByTestId('backup-code')).toBeNull();
});
