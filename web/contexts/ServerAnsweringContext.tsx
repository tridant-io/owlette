'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useFirestoreAnswering } from '@/hooks/useFirestoreAnswering';

// answering outside the provider: nothing there waits on firestore
const ServerAnsweringContext = createContext(true);

/** one probe for the app, so a page loaded mid-outage says so at once rather than after its own wait. */
export function ServerAnsweringProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const answering = useFirestoreAnswering(user?.uid);
  return <ServerAnsweringContext.Provider value={answering}>{children}</ServerAnsweringContext.Provider>;
}

/** false while firestore has stopped answering this browser. */
export function useServerAnswering(): boolean {
  return useContext(ServerAnsweringContext);
}
