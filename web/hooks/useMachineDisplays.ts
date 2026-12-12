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
 * is none: a mac or a linux agent before 4.2.16 writes no profile. only an
 * explicit, successful report of zero monitors means no monitor was detected.
 */
export function useMachineDisplays(siteId: string, machineId: string | null): PickerDisplay[] | null {
  const [read, setRead] = useState<{ key: string; displays: PickerDisplay[] | null } | null>(null);
  const key = `${siteId}/${machineId}`;

  useEffect(() => {
    if (!db || !siteId || !machineId) return;
    const unsubscribe = onSnapshot(
      doc(db, 'sites', siteId, 'machines', machineId, 'hardware', 'display'),
      (snap) => {
        const profile = snap.data();
        const monitors = profile?.monitors as ProfileMonitor[] | undefined;
        if (profile?.enumerationFailed || !Array.isArray(monitors)) {
          setRead({ key, displays: null });
          return;
        }
        const displays = pickerDisplays(monitors);
        // A reported monitor without usable dimensions still counts as attached.
        setRead({ key, displays: monitors.length && !displays.length ? null : displays });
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
