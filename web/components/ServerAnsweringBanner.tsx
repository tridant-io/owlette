'use client';

/**
 * A strip under the app header while firestore has stopped answering a page that has loaded;
 * it goes when the server answers again. Mounted with the header's other strips in PageHeader,
 * at the top of the admin panel's content, and under the top of the few full pages that have no
 * PageHeader (settings/alerts, the swoop picker and session). A page still loading says it on its
 * loading word instead, so each mount stays out of a loading word's way and the message shows once.
 */

import { CloudOff } from 'lucide-react';
import { InlineNotice } from '@/components/ui/inline-notice';
import { SERVER_RETRYING_MESSAGE, useServerAnswering } from '@/contexts/ServerAnsweringContext';

export function ServerAnsweringBanner() {
  if (useServerAnswering()) return null;
  return (
    <div data-testid="server-answering-banner" role="status" className="relative z-10 border-b border-border bg-accent-cyan/10">
      <div className="mx-auto flex max-w-screen-2xl flex-wrap items-center justify-center gap-x-2 gap-y-1 px-4 py-1 text-sm">
        <CloudOff className="h-4 w-4 shrink-0 text-accent-cyan" aria-hidden />
        <span className="text-foreground">{SERVER_RETRYING_MESSAGE}</span>
      </div>
    </div>
  );
}

/**
 * The same message for a card page (an AuthShell, which has no header), as /login says its
 * retry: first in the card's content, which AuthShell swaps for its loading word while loading.
 */
export function ServerAnsweringNotice() {
  if (useServerAnswering()) return null;
  return (
    <InlineNotice data-testid="server-answering-notice">
      <p className="text-sm leading-snug text-foreground">{SERVER_RETRYING_MESSAGE}</p>
    </InlineNotice>
  );
}
