'use client';

import { useState } from 'react';
import { Fingerprint } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { BackupCodesPanel } from '@/components/BackupCodesPanel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { MfaCodeProof } from '@/hooks/useMfaFactors';
import { BACKUP_CODE_LENGTH, type SecondFactorChoices } from '@/lib/secondFactors';
import { toast } from '@/lib/toast';

interface BackupCodesDialogProps {
  open: boolean;
  onClose: () => void;
  /** the ways this account can prove itself on this page. */
  choices: SecondFactorChoices & { passkeyHint: string | null };
  /** the account may still hold codes, which the new sheet retires. */
  replaces: boolean;
  createBackupCodes: (proof?: MfaCodeProof) => Promise<string[]>;
}

/**
 * account settings' way to a new sheet of backup codes. `/api/mfa/backup-codes`
 * takes proof of a factor in the same request, never a signed-in browser alone
 * (a sheet also satisfies `/api/mfa/disable`), so the proof is this dialog's
 * first step and the sheet, shown once, its second.
 */
export function BackupCodesDialog({
  open,
  onClose,
  choices,
  replaces,
  createBackupCodes,
}: BackupCodesDialogProps) {
  const { user } = useAuth();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [code, setCode] = useState('');
  const [useBackupCode, setUseBackupCode] = useState(false);
  const [pending, setPending] = useState<'passkey' | 'code' | null>(null);

  const codeWay = choices.authenticatorCode || choices.backupCode;
  // without an authenticator app the code is a backup code, as on /verify-2fa
  const isBackupCode = useBackupCode || !choices.authenticatorCode;

  const close = () => {
    setCodes(null);
    setCode('');
    setUseBackupCode(false);
    onClose();
  };

  const create = async (way: 'passkey' | 'code') => {
    if (way === 'code' && !code.trim()) {
      toast.error('enter a code to confirm');
      return;
    }

    setPending(way);
    try {
      setCodes(
        await createBackupCodes(way === 'code' ? { code: code.trim(), isBackupCode } : undefined),
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'NotAllowedError') {
        toast.error('passkey verification was cancelled');
      } else {
        toast.error(err instanceof Error ? err.message : 'could not create backup codes');
      }
    } finally {
      setPending(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && close()}>
      <DialogContent
        className="border-border text-foreground sm:max-w-sm"
        // the sheet is shown once: a stray click outside must not take it away
        onInteractOutside={(event) => {
          if (codes) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle className="text-foreground">
            {codes ? 'your backup codes' : 'new backup codes'}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {codes
              ? 'each code signs you in once, in place of your passkey or authenticator code.'
              : replaces
                ? "confirm it's you to create a new sheet of codes. the codes you have now stop working."
                : "confirm it's you to create a sheet of single-use codes, for when you can't use your other factors."}
          </DialogDescription>
        </DialogHeader>

        {codes ? (
          <>
            <BackupCodesPanel codes={codes} account={user?.email} />
            <DialogFooter>
              <Button type="button" className="cursor-pointer" onClick={close}>
                done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <div className="space-y-3">
              {choices.passkey && (
                <Button
                  type="button"
                  variant={codeWay ? 'outline' : 'default'}
                  className="w-full"
                  onClick={() => create('passkey')}
                  disabled={pending !== null}
                >
                  <Fingerprint className="mr-2 h-4 w-4" />
                  {pending === 'passkey' ? 'waiting for passkey...' : 'confirm with passkey'}
                </Button>
              )}
              {codeWay && (
                <>
                  <Input
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                    placeholder={isBackupCode ? 'backup code' : '6-digit code'}
                    aria-label={isBackupCode ? 'backup code' : '6-digit code'}
                    className="border-border bg-background text-foreground placeholder:text-muted-foreground"
                    inputMode={isBackupCode ? 'text' : 'numeric'}
                    maxLength={isBackupCode ? BACKUP_CODE_LENGTH : 6}
                    disabled={pending !== null}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') create('code');
                    }}
                  />
                  {choices.authenticatorCode && choices.backupCode && (
                    <div className="flex items-center gap-2">
                      <Checkbox
                        id="newCodesUseBackupCode"
                        checked={useBackupCode}
                        onCheckedChange={(checked) => {
                          setUseBackupCode(checked === true);
                          setCode('');
                        }}
                        disabled={pending !== null}
                      />
                      <Label
                        htmlFor="newCodesUseBackupCode"
                        className="cursor-pointer text-xs text-muted-foreground"
                      >
                        use a backup code instead
                      </Label>
                    </div>
                  )}
                </>
              )}
              {!choices.passkey && !codeWay && choices.passkeyHint && (
                <p className="text-xs text-muted-foreground">{choices.passkeyHint}</p>
              )}
            </div>

            <DialogFooter className="gap-2 sm:gap-0">
              <Button
                type="button"
                variant="ghost"
                className="cursor-pointer border border-border bg-secondary"
                onClick={close}
                disabled={pending !== null}
              >
                cancel
              </Button>
              {codeWay && (
                <Button
                  type="button"
                  className="cursor-pointer"
                  onClick={() => create('code')}
                  disabled={pending !== null}
                >
                  {pending === 'code' ? 'checking...' : 'create codes'}
                </Button>
              )}
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
