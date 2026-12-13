/** @jest-environment node */

/**
 * Tests for deviceResolvers.ts — generic device selection helpers.
 *
 * Verifies: resolveDevice, shouldShowDeviceDropdown.
 */

import type { Machine } from '@/hooks/useFirestore';
import { dashboardDevices, resolveDevice, shouldShowDeviceDropdown, unionIds } from '@/lib/deviceResolvers';

type Device = { id: string; label?: string };

const d = (id: string, label?: string): Device => ({ id, label });

describe('resolveDevice', () => {
  it('returns null when devices is undefined', () => {
    expect(resolveDevice(undefined, 'a', 'b')).toBeNull();
  });

  it('returns null when devices is empty', () => {
    expect(resolveDevice<Device>([], 'a', 'b')).toBeNull();
  });

  it('returns the selected device when it exists in the list', () => {
    const devices = [d('a'), d('b'), d('c')];
    expect(resolveDevice(devices, 'b', 'a')).toEqual(d('b'));
  });

  it('falls through to primary when the selected device is not in the list', () => {
    const devices = [d('a'), d('b')];
    expect(resolveDevice(devices, 'missing', 'a')).toEqual(d('a'));
  });

  it('returns the primary device when no selection is provided', () => {
    const devices = [d('a'), d('b'), d('c')];
    expect(resolveDevice(devices, null, 'c')).toEqual(d('c'));
  });

  it('returns the first device when no selection and no primary are provided', () => {
    const devices = [d('a'), d('b')];
    expect(resolveDevice(devices, null, null)).toEqual(d('a'));
  });

  it('returns the first device when both selection and primary are missing from the list', () => {
    const devices = [d('a'), d('b')];
    expect(resolveDevice(devices, 'ghost', 'phantom')).toEqual(d('a'));
  });

  it('treats undefined selectedId and primaryId like null', () => {
    const devices = [d('a'), d('b')];
    expect(resolveDevice(devices, undefined, undefined)).toEqual(d('a'));
  });
});

describe('dashboardDevices', () => {
  const device = { isMissing: false, isOrphan: false };
  const io = { readBps: 0, writeBps: 0, readIops: 0, writeIops: 0 };
  const machine: Machine = {
    machineId: 'render', online: true, lastHeartbeat: 0,
    metrics: {
      schemaVersion: 2, primary: { gpu: 'GPU-a', disk: 'C:' },
      diskio: { 'C:': { ...io, busyPct: 3 }, 'D:': { ...io, busyPct: 90 } },
    },
    devices: {
      cpus: [], nics: [],
      gpus: [
        { ...device, id: 'GPU-a', name: 'RTX', usagePercent: 0 },
        { ...device, id: 'GPU-b', name: 'RTX', usagePercent: 38 },
        { ...device, id: 'GPU-c', name: 'Quadro', usagePercent: 21 },
        { ...device, id: 'GPU-d', name: 'GPU-d', usagePercent: 99, isMissing: true },
      ],
      disks: [
        { ...device, id: 'C:', percent: 80 },
        { ...device, id: 'D:', percent: 25 },
      ],
    },
  };

  it('uses live activity even when the primary is idle or a pin has gone missing', () => {
    const result = dashboardDevices(machine, { gpu: 'GPU-d', disk: 'Z:' });
    expect(result.gpuDevice?.id).toBe('GPU-b');
    expect(result.diskDevice?.id).toBe('D:');
    expect(result.gpuOptions.map(g => g.label)).toEqual(['GPU 1 · RTX', 'GPU 2 · RTX', 'Quadro']);
    expect(result.history).toMatchObject({ gpu: 'GPU-b', disk: 'D:', gpuName: undefined });
  });

  it('respects model defaults and lets a machine override either one, including with auto', () => {
    const columns = { gpu: 'Quadro', disk: 'C:' };
    expect(dashboardDevices(machine, {}, columns).history).toMatchObject({ gpu: 'GPU-c', disk: 'C:' });
    expect(dashboardDevices(machine, { gpu: 'GPU-a', disk: 'D:' }, columns).history)
      .toMatchObject({ gpu: 'GPU-a', disk: 'D:' });
    expect(dashboardDevices(machine, { gpu: 'auto', disk: 'auto' }, columns).history)
      .toMatchObject({ gpu: 'GPU-b', disk: 'D:' });
  });

  it('breaks ties with the primary and keeps hardware IDs out of missing model labels', () => {
    const gpus = ['GPU-abcdef12', 'apple-gpu-0'].map(id => ({ ...device, id, name: id, usagePercent: 0 }));
    const result = dashboardDevices({
      ...machine, devices: { ...machine.devices!, gpus },
      metrics: { ...machine.metrics, primary: { gpu: 'apple-gpu-0' } },
    });
    expect(result.gpuDevice?.id).toBe('apple-gpu-0');
    expect(result.gpuOptions.map(g => g.label)).toEqual(['GPU 1', 'GPU 2']);
  });
});

describe('shouldShowDeviceDropdown', () => {
  it('returns false when devices is undefined', () => {
    expect(shouldShowDeviceDropdown(undefined)).toBe(false);
  });

  it('returns false when devices is empty', () => {
    expect(shouldShowDeviceDropdown([])).toBe(false);
  });

  it('returns false when there is exactly one device', () => {
    expect(shouldShowDeviceDropdown([{ id: 'a' }])).toBe(false);
  });

  it('returns true when there are two or more devices', () => {
    expect(shouldShowDeviceDropdown([{ id: 'a' }, { id: 'b' }])).toBe(true);
    expect(shouldShowDeviceDropdown([{ id: 'a' }, { id: 'b' }, { id: 'c' }])).toBe(true);
  });
});

describe('unionIds', () => {
  it('returns an empty array for no lists', () => {
    expect(unionIds([])).toEqual([]);
  });

  it('de-duplicates ids across lists, preserving first-seen order', () => {
    expect(unionIds([['a', 'b'], ['b', 'c'], ['a', 'd']])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('handles empty inner lists', () => {
    expect(unionIds([[], ['x'], []])).toEqual(['x']);
  });
});
