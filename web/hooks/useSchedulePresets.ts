'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { db } from '@/lib/firebase';
import {
  collection,
  onSnapshot,
  Timestamp,
} from 'firebase/firestore';
import type { ScheduleBlock } from '@/hooks/useFirestore';
import { BUILT_IN_PRESETS } from '@/lib/scheduleDefaults';

/** Deterministic ID for a built-in preset */
function builtInId(name: string): string {
  return `builtin-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

/** Stable empty array so useMemo deps don't churn while no site is loaded. */
const EMPTY_SCHEDULE_PRESETS: SchedulePreset[] = [];

export interface SchedulePreset {
  id: string;
  name: string;
  description?: string;
  blocks: ScheduleBlock[];
  isBuiltIn: boolean;
  order: number;
  createdBy: string;
  /** null for built-in presets that have no Firestore override (never persisted). */
  createdAt: Timestamp | null;
  updatedAt?: Timestamp;
}

export interface UseSchedulePresetsReturn {
  presets: SchedulePreset[];
  loading: boolean;
  error: string | null;
  createPreset: (preset: Omit<SchedulePreset, 'id' | 'createdAt' | 'updatedAt'>) => Promise<string>;
  updatePreset: (id: string, updates: Partial<SchedulePreset>) => Promise<void>;
  deletePreset: (id: string) => Promise<void>;
}

/**
 * Site-scoped schedule presets — config/{siteId}/schedule_presets/{presetId}.
 * Built-ins are merged in client-side from BUILT_IN_PRESETS; an admin edit persists a
 * Firestore override that takes precedence.
 */
export function useSchedulePresets(siteId: string | null): UseSchedulePresetsReturn {
  // Pins presets to the site they came from so `loading` derives at render with no sync
  // setState in the effect. Null until the first snapshot lands, which keeps the editor in
  // loading rather than flashing built-in defaults as if there were no overrides.
  const [state, setState] = useState<{
    firestorePresets: SchedulePreset[];
    loadedSiteId: string | null;
    error: string | null;
  }>({
    firestorePresets: [],
    loadedSiteId: null,
    error: null,
  });

  useEffect(() => {
    if (!db || !siteId) return;

    const presetsRef = collection(db, 'config', siteId, 'schedule_presets');

    const unsubscribe = onSnapshot(
      presetsRef,
      (snapshot) => {
        const data: SchedulePreset[] = [];
        snapshot.forEach((docSnap) => {
          data.push({ id: docSnap.id, ...docSnap.data() } as SchedulePreset);
        });
        setState({ firestorePresets: data, loadedSiteId: siteId, error: null });
      },
      (err) => {
        console.error('Error fetching schedule presets:', err);
        setState((prev) => ({ ...prev, error: err.message }));
      }
    );

    return () => unsubscribe();
  }, [siteId]);

  // Only data for the currently-requested site; a null siteId stays loading, or the editor
  // flashes built-in defaults as if no overrides existed.
  const firestorePresets = state.loadedSiteId === siteId ? state.firestorePresets : EMPTY_SCHEDULE_PRESETS;
  const loading = !!db && (!siteId || state.loadedSiteId !== siteId);
  const error = state.error;

  const presets = useMemo(() => {
    const firestoreById = new Map(firestorePresets.map(p => [p.id, p]));

    // Firestore override wins over the hardcoded default.
    const builtIns: SchedulePreset[] = BUILT_IN_PRESETS.map((bp, i) => {
      const id = builtInId(bp.name);
      const override = firestoreById.get(id);
      if (override) return override;
      return {
        id,
        name: bp.name,
        description: bp.description,
        blocks: bp.blocks,
        isBuiltIn: true,
        order: i,
        createdBy: '',
        createdAt: null,
      };
    });

    // Custom = everything in Firestore that isn't a built-in override.
    const builtInIds = new Set(BUILT_IN_PRESETS.map(bp => builtInId(bp.name)));
    const custom = firestorePresets
      .filter(p => !builtInIds.has(p.id))
      .sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        return a.name.localeCompare(b.name);
      });

    return [...builtIns, ...custom];
  }, [firestorePresets]);

  const createPreset = useCallback(async (
    preset: Omit<SchedulePreset, 'id' | 'createdAt' | 'updatedAt'>
  ): Promise<string> => {
    if (!db || !siteId) throw new Error('Firebase not configured');

    const response = await fetch(`/api/sites/${encodeURIComponent(siteId)}/presets/schedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(preset),
    });
    if (!response.ok) throw new Error(await readApiError(response, 'failed to create schedule preset'));

    const body = await response.json();
    return body.presetId;
  }, [siteId]);

  const updatePreset = useCallback(async (
    id: string,
    updates: Partial<SchedulePreset>
  ): Promise<void> => {
    if (!db || !siteId) throw new Error('Firebase not configured');

    const response = await fetch(`/api/sites/${encodeURIComponent(siteId)}/presets/schedule/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(updates),
    });
    if (!response.ok) throw new Error(await readApiError(response, 'failed to update schedule preset'));
  }, [siteId]);

  const deletePreset = useCallback(async (id: string): Promise<void> => {
    if (!db || !siteId) throw new Error('Firebase not configured');

    const response = await fetch(`/api/sites/${encodeURIComponent(siteId)}/presets/schedule/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!response.ok) throw new Error(await readApiError(response, 'failed to delete schedule preset'));
  }, [siteId]);

  return {
    presets,
    loading,
    error,
    createPreset,
    updatePreset,
    deletePreset,
  };
}

async function readApiError(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json();
    return body.detail ?? body.title ?? `${fallback} (${response.status})`;
  } catch {
    return `${fallback} (${response.status})`;
  }
}
