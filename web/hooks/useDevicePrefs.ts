'use client';

import { useEffect, useState, useCallback } from 'react';
import {
  doc,
  onSnapshot,
  setDoc,
  deleteField,
} from 'firebase/firestore';
import { useAuth } from '@/contexts/AuthContext';
import { useDemoContext } from '@/contexts/DemoContext';
import { db } from '@/lib/firebase';

export type DeviceKind = 'cpu' | 'disk' | 'gpu' | 'nic';

export interface DeviceSelection {
  cpu?: string;
  disk?: string;
  gpu?: string;
  nic?: string;
}

export interface DevicePrefs {
  listView: DeviceSelection;
  cardView: Record<string, DeviceSelection>;
}

export interface UseDevicePrefsResult {
  prefs: DevicePrefs;
  loading: boolean;
  setListPref: (kind: DeviceKind, id: string | null) => void;
  machinePref: (machineId: string) => DeviceSelection | undefined;
  setMachinePref: (machineId: string, kind: DeviceKind, id: string | null) => void;
}

const DEFAULT_PREFS: DevicePrefs = { listView: {}, cardView: {} };

export function useDevicePrefs(siteId: string): UseDevicePrefsResult {
  const { user } = useAuth();
  // a signed-in visitor's own prefs are neither read nor written from the demo
  const demo = useDemoContext();
  const uid = demo ? null : user?.uid ?? null;

  const [prefs, setPrefs] = useState<DevicePrefs>(DEFAULT_PREFS);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    if (!db || !uid) return;

    const ref = doc(db, 'users', uid, 'devicePrefs', 'global');
    const unsubscribe = onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Partial<DevicePrefs>;
          setPrefs({
            listView: data.listView ?? {},
            cardView: data.cardView ?? {},
          });
        } else {
          setPrefs(DEFAULT_PREFS);
        }
        setLoading(false);
      },
      (err) => {
        console.error('Error subscribing to device prefs:', err);
        setLoading(false);
      }
    );

    return () => {
      unsubscribe();
      // Reset to defaults so a new sign-in doesn't briefly show the prior user's prefs.
      setPrefs(DEFAULT_PREFS);
      setLoading(true);
    };
  }, [uid]);

  const machinePref = useCallback((machineId: string) => {
    // Older cards saved by hostname alone. New choices also distinguish sites.
    return prefs.cardView[`${siteId}/${machineId}`] ?? prefs.cardView[machineId];
  }, [prefs.cardView, siteId]);

  // One merge per choice. Literal map keys also work for hostnames containing dots.
  // Firestore immediately echoes local writes to the listener. The demo stays in memory.
  const save = useCallback((kind: DeviceKind, id: string | null, machineId?: string) => {
    const key = machineId && `${siteId}/${machineId}`;
    if (uid && db) {
      const value = id ?? deleteField();
      const legacy = key && machineId && !prefs.cardView[key] ? prefs.cardView[machineId] : undefined;
      const changes = { ...legacy, [kind]: value };
      // An empty map also records that the last legacy pin was cleared for this site.
      if (legacy && id === null) delete changes[kind];
      const patch = key ? { cardView: { [key]: changes } } : { listView: changes };
      void setDoc(doc(db, 'users', uid, 'devicePrefs', 'global'), patch, { merge: true })
        .catch(err => console.error('Error writing device prefs:', err));
      return;
    }

    setPrefs(prev => {
      const next = { ...(key ? prev.cardView[key] : prev.listView) };
      if (id === null) delete next[kind];
      else next[kind] = id;
      return key
        ? { ...prev, cardView: { ...prev.cardView, [key]: next } }
        : { ...prev, listView: next };
    });
  }, [uid, siteId, prefs.cardView]);

  const setMachinePref = useCallback((machineId: string, kind: DeviceKind, id: string | null) => {
    save(kind, id, machineId);
  }, [save]);

  return { prefs, loading: uid ? loading : false, setListPref: save, machinePref, setMachinePref };
}
