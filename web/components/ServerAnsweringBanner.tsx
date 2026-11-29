'use client';

/**
 * A strip under the app header while firestore has stopped answering a page that has loaded;
 * it goes when the server answers again. Mounted with the header's other strips in PageHeader,
 * and at the top of the admin panel's content. Both render only once auth has loaded, so a
 * page still loading says it on its loading word instead and the message shows once.
 */

import { CloudOff } from 'lucide-react';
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
