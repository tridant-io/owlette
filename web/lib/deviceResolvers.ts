import type { DeviceSelection } from '@/hooks/useDevicePrefs';
import type { Machine } from '@/hooks/useFirestore';

/** A live pin wins. When comparing activity, the primary device breaks ties. */
export function resolveDevice<T extends { id: string }>(
  devices: T[] | undefined,
  selectedId: string | null | undefined,
  primaryId: string | null | undefined,
  activity?: (device: T) => number,
): T | null {
  if (!devices || devices.length === 0) return null;
  if (selectedId) {
    const match = devices.find(d => d.id === selectedId);
    if (match) return match;
  }
  const primary = devices.find(d => d.id === primaryId) ?? devices[0];
  if (!activity) return primary;
  return devices.reduce((best, d) => activity(d) > activity(best) ? d : best, primary);
}

type Gpu = { id: string; name?: string };

export function gpuModel(gpu: Gpu, index: number): string {
  const name = gpu.name?.trim();
  // A metrics-only profile uses the hardware ID as its name.
  return name && name !== gpu.id && name !== 'N/A' && name !== 'Unknown GPU'
    ? name
    : `GPU ${index + 1}`;
}

/** Use profile order so identical boards keep their number when one stops reporting. */
export function gpuLabel(gpu: Gpu, index: number, gpus: readonly Gpu[]): string {
  const model = gpuModel(gpu, index);
  const duplicate = gpus.some((other, i) => i !== index && gpuModel(other, i) === model);
  return duplicate ? `GPU ${index + 1} · ${model}` : model;
}

/** Column defaults apply to unpinned machines. Pins always use hardware IDs. */
export function dashboardDevices(
  machine: Machine,
  pins: DeviceSelection = {},
  columns: DeviceSelection = {},
) {
  const { primary, diskio } = machine.metrics ?? {};
  const gpus = machine.devices?.gpus ?? [];
  const disks = machine.devices?.disks ?? [];
  const liveGpus = gpus.filter(g => !g.isMissing && g.usagePercent != null);
  const liveDisks = disks.filter(d => !d.isMissing && d.percent != null);
  const gpuOptions = liveGpus.map(g => ({ id: g.id, label: gpuLabel(g, gpus.indexOf(g), gpus) }));

  // Older column preferences stored a single GPU UUID instead of a model.
  const matching = !pins.gpu && columns.gpu
    ? liveGpus.filter(g => g.id === columns.gpu || gpuModel(g, gpus.indexOf(g)) === columns.gpu)
    : [];
  const gpuDevice = resolveDevice(matching.length ? matching : liveGpus, pins.gpu, primary?.gpu,
    g => g.usagePercent ?? 0);

  const hasBusyTime = liveDisks.some(d => (diskio?.[d.id]?.busyPct ?? 0) > 0);
  const diskDevice = resolveDevice(liveDisks, pins.disk ?? columns.disk, primary?.disk, d => {
    const io = diskio?.[d.id];
    if (!io) return 0;
    return hasBusyTime ? io.busyPct ?? 0 : (io.readBps ?? 0) + (io.writeBps ?? 0);
  });

  return {
    gpuDevice,
    diskDevice,
    history: {
      disk: disks.length > 1 ? diskDevice?.id : undefined,
      gpu: gpus.length > 1 ? gpuDevice?.id : undefined,
      // Some older history buckets used model names. Only match unambiguous ones.
      gpuName: gpuDevice?.name && !gpus.some(g => g !== gpuDevice && g.name === gpuDevice.name)
        ? gpuDevice.name : undefined,
    },
    gpuOptions,
    diskOptions: liveDisks.map(d => ({ id: d.id, label: d.id })),
  };
}

/** Hidden when there is one device or none. */
export function shouldShowDeviceDropdown<T>(devices: T[] | undefined): boolean {
  return !!devices && devices.length > 1;
}

/**
 * De-duplicated union in first-seen order, for selectors shared across machines
 * (the list view's column-header dropdowns).
 */
export function unionIds(lists: string[][]): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    for (const id of list) set.add(id);
  }
  return [...set];
}
