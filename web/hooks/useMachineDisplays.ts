'use client';

import { useEffect, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { pickerDisplays, type PickerDisplay, type ProfileMonitor } from '@/lib/swoop/pickerDisplays';

/**
 * a machine's displays for its swoop picker card, from the display profile the
 * agent keeps at `sites/{siteId}/machines/{machineId}/hardware/display`. only
 * that document: the dashboard's `useDisplayState` also reads the assigned
 * layout, which a card has no use for. null until it is read, and where there
 * is none: a mac or linux agent writes no profile, nor does an older one.
 */
export function useMachineDisplays(siteId: string, machineId: string): PickerDisplay[] | null {
  const [read, setRead] = useState<{ key: string; displays: PickerDisplay[] | null } | null>(null);
  const key = `${siteId}/${machineId}`;

  useEffect(() => {
    if (!db || !siteId || !machineId) return;
    const unsubscribe = onSnapshot(
      doc(db, 'sites', siteId, 'machines', machineId, 'hardware', 'display'),
      (snap) => {
        const monitors = snap.data()?.monitors as ProfileMonitor[] | undefined;
        setRead({ key, displays: Array.isArray(monitors) ? pickerDisplays(monitors) : null });
      },
      (error) => {
        // supplementary: the card still opens its machine without it
        console.debug(`[useMachineDisplays] ${machineId}:`, error);
        setRead({ key, displays: null });
      },
    );
    return () => unsubscribe();
  }, [siteId, machineId, key]);

  // another machine's displays are not this one's
  return read?.key === key ? read.displays : null;
}
