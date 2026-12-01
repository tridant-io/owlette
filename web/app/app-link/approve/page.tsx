'use client';

import { Suspense, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { AuthShell, AuthSignedInAs } from '@/components/auth/AuthShell';
import { ServerAnsweringNotice } from '@/components/ServerAnsweringBanner';
import { Button } from '@/components/ui/button';
import { AppLinkError, approveAppLink } from '@/lib/appLink';

const TITLE = 'sign in to owlette swoop?';
const DESCRIPTION = 'on this computer. approve only if you just clicked sign in with your browser in the app.';

type ApproveState = 'ask' | 'approving' | 'done' | 'cancelled' | 'gone' | 'used' | 'failed';

const OUTCOME_COPY: Partial<Record<ApproveState, string>> = {
  done: 'done, go back to owlette swoop',
  cancelled: 'cancelled. owlette swoop was not signed in. you can close this tab.',
  gone: 'that sign-in request has expired. start again from owlette swoop.',
  used: 'that sign-in request was already answered. start again from owlette swoop if it is still asking.',
};

/**
 * `/app-link/approve?code=` — the system browser half of a cold app start (protected: the proxy
 * demands a session with mfa complete). Approving hands this browser's account and mfa state to the
 * owlette swoop window that asked; see lib/appLink.server.ts.
 */
function ApproveInner() {
  const searchParams = useSearchParams();
  const { user, signOut } = useAuth();
  const router = useRouter();
  const code = searchParams.get('code') ?? '';
  const [state, setState] = useState<ApproveState>(code ? 'ask' : 'gone');

  const approve = async () => {
    setState('approving');
    try {
      await approveAppLink(code);
      setState('done');
    } catch (error) {
      const status = error instanceof AppLinkError ? error.status : 0;
      setState(status === 404 ? 'gone' : status === 409 ? 'used' : 'failed');
    }
  };

  // the wrong account at this screen is a real case (a shared desk, a browser left
  // signed in): the way out is here, and it returns to this very page after sign-in
  const signInAsSomeoneElse = async () => {
    const here = `${window.location.pathname}${window.location.search}`;
    await signOut();
    router.replace(`/login?redirect=${encodeURIComponent(here)}`);
  };
  const footer = user?.email ? (
    <AuthSignedInAs email={user.email} onSwitch={() => void signInAsSomeoneElse()} />
  ) : undefined;

  const outcome = OUTCOME_COPY[state];
  if (outcome) {
    return (
      <AuthShell compact brandTitle={TITLE} brandDescription={DESCRIPTION} footer={footer}>
        <ServerAnsweringNotice />
        <div className="space-y-3 text-center" role="status">
          {state === 'done' ? <CheckCircle2 className="mx-auto h-8 w-8 text-success" /> : null}
          <p className="text-sm text-foreground">{outcome}</p>
        </div>
      </AuthShell>
    );
  }

  const busy = state === 'approving';
  return (
    <AuthShell compact brandTitle={TITLE} brandDescription={DESCRIPTION} footer={footer}>
      <ServerAnsweringNotice />
      {state === 'failed' ? (
        <p role="alert" className="text-sm text-destructive">
          that didn&apos;t work. try again.
        </p>
      ) : null}
      <div className="flex gap-3">
        <Button type="button" variant="outline" className="flex-1" disabled={busy} onClick={() => setState('cancelled')}>
          cancel
        </Button>
        <Button type="button" className="flex-1" disabled={busy} onClick={approve}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'approve'}
        </Button>
      </div>
    </AuthShell>
  );
}

export default function AppLinkApprovePage() {
  return (
    <Suspense fallback={<AuthShell compact brandTitle={TITLE} loading />}>
      <ApproveInner />
    </Suspense>
  );
}
