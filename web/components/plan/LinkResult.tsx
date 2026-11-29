'use client';

/**
 * the result of linking a tridant account (adr 0018). /api/auth/tridant/callback
 * puts it in `?link=` on the page the link started from: the plan page, or a
 * site's billing section. both read it with `useLinkResult` and show it with
 * `LinkNotice`, so the two say the same for every outcome.
 */

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { toast } from '@/lib/toast';

/** starts linking a tridant account; the result comes back to `returnPath`. */
export function linkTridantHref(returnPath: string): string {
  return `/api/auth/tridant/link?return=${encodeURIComponent(returnPath)}`;
}

interface TridantAccount {
  id: string;
  name: string;
}

export type LinkResult =
  | { kind: 'done' }
  | { kind: 'choose'; accounts: TridantAccount[] }
  | { kind: 'no_org' }
  | { kind: 'failed'; code: string | null };

const ACCOUNT_ID = /^org_[A-Za-z0-9_-]{1,64}$/;
const FAILURE_CODE = /^[a-z0-9_]{1,64}$/;
const MAX_ACCOUNTS = 20;
const ACCOUNT_NAME_MAX = 80;

/**
 * the tridant accounts to choose from, as the link callback put them in the
 * url. anyone can write a url, so whatever is not a well-formed entry is
 * dropped and the names are only ever rendered as text.
 */
function readAccounts(encoded: string | null): TridantAccount[] {
  if (!encoded) return [];
  try {
    const binary = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!Array.isArray(parsed)) return [];

    const names = new Map<string, string>();
    for (const entry of parsed) {
      if (names.size >= MAX_ACCOUNTS) break;
      if (typeof entry !== 'object' || entry === null) continue;
      const { id, name } = entry as { id?: unknown; name?: unknown };
      if (typeof id !== 'string' || !ACCOUNT_ID.test(id)) continue;
      const shown = typeof name === 'string' ? name.trim().slice(0, ACCOUNT_NAME_MAX) : '';
      names.set(id, shown || id);
    }
    return Array.from(names, ([id, name]) => ({ id, name }));
  } catch {
    return [];
  }
}

/** null when the url carries no result. */
function readLinkResult(params: { get(name: string): string | null }): LinkResult | null {
  switch (params.get('link')) {
    case 'done':
      return { kind: 'done' };
    case 'no_org':
      return { kind: 'no_org' };
    case 'choose': {
      const accounts = readAccounts(params.get('orgs'));
      return accounts.length > 0 ? { kind: 'choose', accounts } : { kind: 'failed', code: null };
    }
    case 'failed': {
      const code = params.get('code');
      return { kind: 'failed', code: code !== null && FAILURE_CODE.test(code) ? code : null };
    }
    default:
      return null;
  }
}

/**
 * the url's link result, read once. once `ready`, a finished link is confirmed
 * with a toast and `onLinked`, and the result is dropped from the url by going
 * to `path`, the page without it. the result outlives the url, so the notice stays.
 */
export function useLinkResult(path: string, onLinked: () => void, ready = true): LinkResult | null {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [result] = useState(() => readLinkResult(searchParams));
  const handled = useRef(false);

  useEffect(() => {
    if (!result || handled.current || !ready) return;
    handled.current = true;
    if (result.kind === 'done') {
      toast.success('your tridant account is linked');
      onLinked();
    }
    // so a reload does not repeat the toast or the notice.
    router.replace(path, { scroll: false });
  }, [result, ready, onLinked, path, router]);

  return result;
}

const NOT_OWNED = "you don't own that tridant account, so it wasn't linked. choose one you own.";
const EXPIRED = 'the link attempt expired before it finished. start it again.';
// a map, not an object: the code comes out of the url, and `constructor` is a key of every object.
const LINK_FAILURES = new Map([
  ['org_not_owned', NOT_OWNED],
  ['owner_required', NOT_OWNED],
  [
    'id_token_not_fresh',
    'that tridant sign-in was more than 10 minutes old, which is too old to link with. link it again and sign in when asked.',
  ],
  [
    'subject_linked_elsewhere',
    'this owlette account is already linked to another tridant account. contact support to move it.',
  ],
  ['access_denied', 'the tridant sign-in was cancelled, so nothing was linked.'],
  ['state_missing', EXPIRED],
  ['state_mismatch', EXPIRED],
  [
    'session_mismatch',
    'you came back signed in to a different owlette account than the one that started linking. nothing was linked.',
  ],
]);

function linkFailure(code: string | null): string {
  if (code === null) return 'linking your tridant account failed. try again.';
  return (
    LINK_FAILURES.get(code) ??
    `linking your tridant account failed (${code}). try again, or contact support with that code.`
  );
}

/** every outcome but `done`, which is a toast. `linkHref` starts the link again, for the account chosen. */
export function LinkNotice({ result, linkHref }: { result: LinkResult | null; linkHref: string }) {
  if (!result || result.kind === 'done') return null;
  if (result.kind === 'choose') {
    return (
      <InlineNotice data-testid="link-choose">
        <p className="text-sm text-foreground">
          you own more than one tridant account. choose the one to link:
        </p>
        <div className="flex flex-wrap gap-2">
          {result.accounts.map(({ id, name }) => (
            <Button key={id} asChild variant="outline" size="sm" className="max-w-full">
              <a href={`${linkHref}&org=${id}`}>
                <span className="truncate">{name}</span>
              </a>
            </Button>
          ))}
        </div>
      </InlineNotice>
    );
  }
  return (
    <InlineNotice data-testid={result.kind === 'no_org' ? 'link-no-org' : 'link-failed'}>
      <p className="text-sm text-foreground">
        {result.kind === 'no_org'
          ? "that tridant sign-in doesn't own a tridant account, so there was nothing to link. sign in as the owner and link again."
          : linkFailure(result.code)}
      </p>
    </InlineNotice>
  );
}
