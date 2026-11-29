'use client';

/**
 * whether firestore is answering this signed-in browser: false once the user's own
 * document has gone FIRESTORE_ANSWER_TIMEOUT_MS without a snapshot from the server, true
 * again with the next one. the sdk keeps retrying on its own; this only lets a page say so.
 *
 * the user document is the probe because the auth context already listens to it: the sdk
 * serves both listeners from one target, so this reads nothing of its own.
 */

import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';

export const FIRESTORE_ANSWER_TIMEOUT_MS = 10_000;

export function useFirestoreAnswering(uid: string | null | undefined): boolean {
  // the uid whose probe went quiet, so another user, or none, starts out answering
  const [quietUid, setQuietUid] = useState<string | null>(null);

  useEffect(() => {
    if (!uid || !db) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const wait = () => {
      if (!timer) timer = setTimeout(() => setQuietUid(uid), FIRESTORE_ANSWER_TIMEOUT_MS);
    };
    const answered = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      setQuietUid(null);
    };

    wait();
    const unsubscribe = onSnapshot(
      doc(db, 'users', uid),
      { includeMetadataChanges: true },
      // from cache is the sdk standing in for a server it can't reach
      (snap) => (snap.metadata.fromCache ? wait() : answered()),
      // a refusal still came from the server
      answered,
    );
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [uid]);

  return !uid || quietUid !== uid;
}
