'use client';

import { useCallback, useEffect, useState } from 'react';
import { startAuthentication } from '@simplewebauthn/browser';
import type { PasskeyInfo } from '@/lib/webauthn.server';

/**
 * Single client-side owner of the account's second-factor inventory.
 *
 * Fetch-based, never a direct Firestore read — it cannot be otherwise:
 * `firestore.rules` keeps `mfaFactors`/`mfaEnrolledAt` Admin-SDK-only, so
 * `/api/mfa/factors` is the only route this state travels.
 *
 * Passkey register/delete/rename deliberately stay in `usePasskeys`; this hook
 * reports the inventory and owns the mutations that had no client before —
 * removing TOTP, the in-place step-up that unblocks enrollment, and a new sheet
 * of backup codes.
 */

/** A code typed as proof: the authenticator's, or an unused backup code. */
export interface MfaCodeProof {
  code: string;
  isBackupCode: boolean;
}

export interface MfaTotpFactor {
  enrolled: boolean;
  /** ISO-8601, or null on an account enrolled before the field existed. */
  enrolledAt: string | null;
}

export interface MfaFactorsSnapshot {
  totp: MfaTotpFactor;
  passkeys: PasskeyInfo[];
  /** TOTP (0 or 1) + registered passkeys. Zero means mandatory setup. */
  totalFactors: number;
  /** Unused backup codes, so a code is offered only while one is left; null when unknown. */
  backupCodeCount: number | null;
  /**
   * Has this session cleared an MFA challenge? Mirrors `checkMfaEnrollmentGate`
   * so the UI can offer a step-up before walking into a 403.
   */
  mfaVerified: boolean;
}

/** What the UI renders before the first response lands. */
const EMPTY_SNAPSHOT: MfaFactorsSnapshot = {
  totp: { enrolled: false, enrolledAt: null },
  passkeys: [],
  totalFactors: 0,
  backupCodeCount: null,
  mfaVerified: false,
};

/** Pull the server's own sentence out of a failed response, else a fallback. */
async function errorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error || fallback;
}

/**
 * A passkey assertion scoped to the session's own credentials, from
 * `/api/passkeys/step-up/options`, NOT `/authenticate/*` (the pre-login route
 * that mints a session). Whichever route takes it decides what it proves.
 */
async function passkeyAssertion(): Promise<{ credential: unknown; challengeId: string }> {
  const optionsRes = await fetch('/api/passkeys/step-up/options', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!optionsRes.ok) {
    throw new Error(await errorMessage(optionsRes, 'failed to start passkey verification'));
  }
  const { options, challengeId } = await optionsRes.json();
  const credential = await startAuthentication({ optionsJSON: options });
  return { credential, challengeId };
}

export function useMfaFactors(userId: string | undefined) {
  const [factors, setFactors] = useState<MfaFactorsSnapshot>(EMPTY_SNAPSHOT);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!userId) {
      setFactors(EMPTY_SNAPSHOT);
      setLoading(false);
      return;
    }

    try {
      setLoading(true);
      // No userId in the request: the route derives it from the session.
      const res = await fetch('/api/mfa/factors');
      if (!res.ok) {
        throw new Error(await errorMessage(res, 'failed to load second factors'));
      }
      const data = (await res.json()) as Partial<MfaFactorsSnapshot>;
      setFactors({
        totp: data.totp ?? EMPTY_SNAPSHOT.totp,
        passkeys: data.passkeys ?? [],
        totalFactors: data.totalFactors ?? 0,
        backupCodeCount: data.backupCodeCount ?? null,
        mfaVerified: data.mfaVerified === true,
      });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed to load second factors');
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  /**
   * Remove the TOTP factor. `/api/mfa/disable` demands live proof every time (a
   * current code or an unused backup code), hence the argument rather than a
   * warm session. Removing the last factor is allowed and re-arms
   * `requiresMfaSetup` — the route owns that decision.
   */
  const removeTotp = useCallback(
    async (code: string, isBackupCode = false) => {
      const res = await fetch('/api/mfa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, isBackupCode }),
      });

      if (!res.ok) {
        throw new Error(await errorMessage(res, 'failed to remove authenticator app'));
      }

      await refresh();
    },
    [refresh],
  );

  /**
   * Clear this session's MFA challenge with a passkey, in place — the
   * enrollment gate refuses a second factor from an unproved session, and
   * bouncing to /verify-2fa costs the user their open dialog.
   */
  const stepUpWithPasskey = useCallback(async () => {
    const verifyRes = await fetch('/api/passkeys/step-up/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await passkeyAssertion()),
    });
    if (!verifyRes.ok) {
      throw new Error(await errorMessage(verifyRes, 'passkey verification failed'));
    }

    // Cookie re-minted with `mfaVerified: true`; refresh drops the callout.
    await refresh();
  }, [refresh]);

  /**
   * Mint a new sheet of backup codes, which retires the old one, and return its
   * plaintext, shown once. `/api/mfa/backup-codes` demands live proof in the
   * request: the code given, or with none a passkey prompt.
   */
  const createBackupCodes = useCallback(
    async (proof?: MfaCodeProof): Promise<string[]> => {
      const res = await fetch('/api/mfa/backup-codes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(proof ?? (await passkeyAssertion())),
      });
      if (!res.ok) {
        throw new Error(await errorMessage(res, 'could not create backup codes'));
      }
      const data = (await res.json()) as { backupCodes?: unknown };
      const codes = Array.isArray(data.backupCodes)
        ? data.backupCodes.filter((code): code is string => typeof code === 'string')
        : [];
      if (codes.length === 0) {
        throw new Error('your backup codes did not come through. try again.');
      }

      await refresh();
      return codes;
    },
    [refresh],
  );

  return {
    factors,
    loading,
    error,
    refresh,
    removeTotp,
    stepUpWithPasskey,
    createBackupCodes,
  };
}
