/** @jest-environment node */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

jest.mock('@/lib/firebase', () => ({ db: null }));
jest.mock('@/hooks/useDisplayActions', () => ({ useDisplayActions: jest.fn() }));

import {
  CATALOGUE_SCHEMA_VERSION,
  catalogueIsCurrent,
  type DisplayModesCatalogue,
} from '@/hooks/useDisplayModes';

function catalogue(over: Partial<DisplayModesCatalogue> = {}): DisplayModesCatalogue {
  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    signatureHash: 'live',
    capturedAt: 1_700_000_000,
    byEdidHash: {},
    ...over,
  };
}

describe('catalogueIsCurrent', () => {
  it('a catalogue built for this topology in this shape is current', () => {
    expect(catalogueIsCurrent(catalogue(), 'live')).toBe(true);
  });

  it('a catalogue for another topology is asked for again', () => {
    expect(catalogueIsCurrent(catalogue({ signatureHash: 'before the cable moved' }), 'live')).toBe(false);
  });

  // an agent upgraded with its monitors unchanged keeps the same signature, so
  // without this the turned mode list it stored before would never be replaced.
  it('a catalogue an older agent wrote is asked for again, same topology or not', () => {
    expect(catalogueIsCurrent(catalogue({ schemaVersion: 1 }), 'live')).toBe(false);
  });

  it('no catalogue is not current', () => {
    expect(catalogueIsCurrent(null, 'live')).toBe(false);
  });

  it('reads the version the agent writes', () => {
    const agent = readFileSync(join(process.cwd(), '..', 'agent', 'src', 'display_manager.py'), 'utf8');
    const written = /^MODES_CATALOGUE_VERSION = (\d+)\r?$/m.exec(agent);
    expect(written && Number(written[1])).toBe(CATALOGUE_SCHEMA_VERSION);
  });
});
