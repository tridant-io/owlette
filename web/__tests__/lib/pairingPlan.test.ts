/** @jest-environment node */

/**
 * `stampPairing` and `recordPairing` (web/lib/pairingPlan.server.ts): every
 * pairing makes the machine doc and stamps `pairedAt` once, in the transaction
 * that hands over the credentials, and a machine whose doc did not exist leaves
 * every machine scope on its site. machine ids start as hostnames and get reused,
 * and the desktop app's own leave-site deletes the doc without reaching
 * `removeMachine`, so a machine that pairs anew must start with no member's
 * grant. one still on the site keeps them.
 * the site's fleet grant (ADR 0017) is pruned in the same case, for the same reason.
 */

jest.mock('@/lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
}));

const mockPrune = jest.fn(async (..._a: unknown[]) => 0);
jest.mock('@/lib/membership.server', () => ({
  pruneMachineFromMembers: (...a: unknown[]) => mockPrune(...a),
}));

const mockFleetPrune = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('@/lib/fleet/cleanup.server', () => ({
  pruneMachineFromFleet: (...a: unknown[]) => mockFleetPrune(...a),
}));

type Doc = Record<string, unknown>;
// the fake store, keyed by document path
let mockDocs: Record<string, Doc> = {};
const mockTxSet = jest.fn();
const mockRunTransaction = jest.fn();

function mockRef(path: string): Record<string, unknown> {
  return {
    path,
    collection: (sub: string) => ({ doc: (id: string) => mockRef(`${path}/${sub}/${id}`) }),
  };
}

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => ({
    collection: (name: string) => ({ doc: (id: string) => mockRef(`${name}/${id}`) }),
    runTransaction: (fn: (tx: unknown) => Promise<unknown>) => mockRunTransaction(fn),
  }),
}));

import logger from '@/lib/logger';
import type { Transaction } from 'firebase-admin/firestore';
import { recordPairing, stampPairing } from '@/lib/pairingPlan.server';

const MACHINE = 'sites/site-1/machines/kiosk-01';

/** stampPairing inside the fake transaction, as each handover runs it. */
function stamp(machineId = 'kiosk-01'): Promise<boolean> {
  return mockRunTransaction((tx: Transaction) => stampPairing(tx, 'site-1', machineId));
}

beforeEach(() => {
  mockDocs = {};
  mockRunTransaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      get: async (ref: { path: string }) => {
        const data = mockDocs[ref.path];
        return { exists: data !== undefined, data: () => data };
      },
      set: (ref: { path: string }, data: Doc, options?: unknown) => mockTxSet(ref.path, data, options),
    }),
  );
});

describe('stampPairing', () => {
  it('makes the machine doc with pairedAt when the site has none, and says it was not there', async () => {
    await expect(stamp()).resolves.toBe(false);

    expect(mockTxSet).toHaveBeenCalledWith(MACHINE, { pairedAt: 'SERVER_TIMESTAMP' }, { merge: true });
  });

  it('keeps the first pairedAt of a machine still on the site', async () => {
    mockDocs[MACHINE] = { pairedAt: 'FIRST' };

    await expect(stamp()).resolves.toBe(true);

    expect(mockTxSet).not.toHaveBeenCalled();
  });

  it('stamps a legacy machine doc with no pairedAt', async () => {
    mockDocs[MACHINE] = { online: true };

    await expect(stamp()).resolves.toBe(true);

    expect(mockTxSet).toHaveBeenCalledWith(MACHINE, { pairedAt: 'SERVER_TIMESTAMP' }, { merge: true });
  });

  it('throws a failed read, so the handover it is part of fails with it', async () => {
    mockRunTransaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        get: async () => {
          throw new Error('contention');
        },
        set: mockTxSet,
      }),
    );

    await expect(stamp()).rejects.toThrow('contention');

    expect(mockTxSet).not.toHaveBeenCalled();
  });

  it('touches no doc for a machine id with a slash', async () => {
    await expect(stamp('pc/commands/pending')).resolves.toBe(true);

    expect(mockTxSet).not.toHaveBeenCalled();
  });
});

describe('recordPairing', () => {
  it('prunes the id of a machine whose doc was not there from every scope once', async () => {
    await recordPairing('site-1', 'kiosk-01', false);

    expect(mockPrune).toHaveBeenCalledTimes(1);
    expect(mockPrune).toHaveBeenCalledWith({ siteId: 'site-1', machineId: 'kiosk-01' });
  });

  it('takes a machine whose doc was not there out of the fleet grant too, once', async () => {
    await recordPairing('site-1', 'kiosk-01', false);

    expect(mockFleetPrune).toHaveBeenCalledTimes(1);
    expect(mockFleetPrune).toHaveBeenCalledWith({ siteId: 'site-1', machineId: 'kiosk-01' });
  });

  it('keeps the grants of a machine still on the site', async () => {
    await recordPairing('site-1', 'kiosk-01', true);

    expect(mockPrune).not.toHaveBeenCalled();
    expect(mockFleetPrune).not.toHaveBeenCalled();
  });

  it('logs a failed prune and still resolves, with the fleet grant pruned', async () => {
    mockPrune.mockRejectedValueOnce(new Error('members query down'));

    await expect(recordPairing('site-1', 'kiosk-01', false)).resolves.toBeUndefined();

    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('machine scopes not pruned'),
      expect.objectContaining({ context: 'pairing', data: { error: 'members query down' } }),
    );
    expect(mockFleetPrune).toHaveBeenCalledTimes(1);
  });

  it('logs a failed fleet prune and still resolves', async () => {
    mockFleetPrune.mockRejectedValueOnce(new Error('settings transaction down'));

    await expect(recordPairing('site-1', 'kiosk-01', false)).resolves.toBeUndefined();

    expect(mockPrune).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('fleet grant not pruned'),
      expect.objectContaining({ context: 'pairing', data: { error: 'settings transaction down' } }),
    );
  });
});
