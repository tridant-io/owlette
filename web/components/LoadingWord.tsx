'use client';

import { useState } from 'react';
import { getLoadingWord } from '@/lib/loadingWords';
import { SERVER_RETRYING_MESSAGE, useServerAnswering } from '@/contexts/ServerAnsweringContext';

/**
 * Renders a random industry-flavoured loading verb (e.g. "cooking...", "rendering...").
 * Word is picked once per mount so it doesn't flicker on re-renders.
 * suppressHydrationWarning avoids a server/client mismatch from Math.random.
 * While firestore isn't answering it says that instead, so a page never waits in silence.
 */
export function LoadingWord() {
  const [word] = useState(getLoadingWord);
  const answering = useServerAnswering();
  return <span suppressHydrationWarning>{answering ? `${word}...` : SERVER_RETRYING_MESSAGE}</span>;
}
