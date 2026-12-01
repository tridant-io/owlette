/** @jest-environment node */

import { NextRequest } from 'next/server';

const mockWriterDelete = jest.fn(() => Promise.resolve());
const mockWriterClose = jest.fn().mockResolvedValue(undefined);
const mockOnWriteError = jest.fn();
const mockSitesGet = jest.fn();

/** Records every query built against a subcollection, for assertions. */
const queryLog: Array<{ collection: string; where?: unknown[]; limit?: number }> = [];

jest.mock('firebase-admin/firestore', () => ({
  FieldPath: { documentId: () => '__name__' },
  FieldValue: { delete: () => '__FIELD_DELETE__' },
  Timestamp: {
    fromDate: (d: Date) => ({ __ts: d.getTime(), toDate: () => d }),
  },
}));

/**
 * `webhook_deliveries`, as the dispatcher and the retry route leave them. `updateTime`
 * moves on every write; `writtenAfterRead` stands for a dispatcher `set()` that lands
 * between the sweep's read and its write.
 */
type DeliveryRecord = { id: string; data: Record<string, unknown>; updateTime: number; writtenAfterRead?: boolean };
let deliveries: DeliveryRecord[] = [];
/** Every `where` a deliveries query was built with. */
const deliveryWheres: unknown[][] = [];
/** Delivery documents the sweep's queries returned, across the run. */
let deliveryReads = 0;
/** What the route's write-error handler answered, per failed write: true means retry. */
const retriedOnError: boolean[] = [];
const mockWriterUpdate = jest.fn();

type DeliverySnapshot = { id: string; get: (field: string) => unknown };

/**
 * A query as Firestore runs it: an equality or a `>` range, ordered by the range field
 * and then the document id, paged by a cursor taken from a snapshot. The cursor needs
 * the range field's value, and a snapshot carries only the fields `select` named, so a
 * page projected without it fails here as it does in the sdk.
 */
function deliveriesStub() {
  const state: { where?: [string, string, unknown]; after?: DeliverySnapshot; limit?: number; fields?: string[] } = {};
  const q = {
    where: (field: string, op: string, value: unknown) => {
      state.where = [field, op, value];
      deliveryWheres.push([field, op, value]);
      return q;
    },
    orderBy: () => q,
    select: (...fields: string[]) => {
      state.fields = fields;
      return q;
    },
    limit: (n: number) => {
      state.limit = n;
      return q;
    },
    startAfter: (doc: DeliverySnapshot) => {
      state.after = doc;
      return q;
    },
    get: async () => {
      const [field, op, value] = state.where as [string, string, unknown];
      if (op !== '==' && op !== '>' && op !== '<') throw new Error(`unexpected deliveries operator: ${op}`);
      const range = op !== '==';
      const matches = (v: unknown) =>
        op === '==' ? v === value : typeof v === typeof value && (op === '>' ? (v as string) > (value as string) : (v as number) < (value as number));
      // a range orders by its field first, then by id
      const compare = (a: [unknown, string], b: [unknown, string]) => {
        if (range && a[0] !== b[0]) return (a[0] as number | string) < (b[0] as number | string) ? -1 : 1;
        return a[1].localeCompare(b[1]);
      };
      let after: [unknown, string] | null = null;
      if (state.after) {
        const cursorValue = range ? state.after.get(field) : undefined;
        if (range && cursorValue === undefined) {
          throw new Error(`Field "${field}" is missing in the provided DocumentSnapshot`);
        }
        after = [cursorValue, state.after.id];
      }
      const page = deliveries
        .filter((d) => matches(d.data[field]))
        .filter((d) => after === null || compare([d.data[field], d.id], after) > 0)
        .sort((a, b) => compare([a.data[field], a.id], [b.data[field], b.id]))
        .slice(0, state.limit ?? Number.MAX_SAFE_INTEGER);
      const fields = state.fields;
      const docs = page.map((d) => {
        const data = { ...d.data };
        return {
          id: d.id,
          ref: { id: d.id, path: `webhook_deliveries/${d.id}` },
          updateTime: d.updateTime,
          get: (f: string) => (fields && !fields.includes(f) ? undefined : data[f]),
        };
      });
      deliveryReads += docs.length;
      for (const d of page) if (d.writtenAfterRead) d.updateTime += 1;
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  };
  return q;
}

/** A writer whose update applies only when the record has not moved since the read. */
function bulkWriterStub() {
  let onError: ((error: unknown) => boolean) | null = null;
  return {
    delete: (ref: { id: string; path?: string }) => {
      if (ref.path?.startsWith('webhook_deliveries/')) deliveries = deliveries.filter((d) => d.id !== ref.id);
      return mockWriterDelete(ref);
    },
    onWriteError: (handler: (error: unknown) => boolean) => {
      onError = handler;
      mockOnWriteError(handler);
    },
    update: (ref: { id: string; path: string }, payload: Record<string, unknown>, precondition?: { lastUpdateTime?: number }) => {
      mockWriterUpdate(ref, payload, precondition);
      const record = deliveries.find((d) => d.id === ref.id);
      if (!record || record.updateTime !== precondition?.lastUpdateTime) {
        const error = { code: 9, failedAttempts: 1, documentRef: ref, message: 'FAILED_PRECONDITION' };
        retriedOnError.push(Boolean(onError?.(error)));
        return Promise.reject(error);
      }
      if (payload.secret === '__FIELD_DELETE__') delete record.data.secret;
      record.updateTime += 1;
      return Promise.resolve();
    },
    close: mockWriterClose,
  };
}

function docRef(id: string) {
  return { id, __ref: true };
}

/** A backlog document. Timestamp fields carry the mocked `Timestamp` shape. */
type BacklogDoc = { id: string } & Record<string, unknown>;

/**
 * Apply a recorded `where(field, op, value)` to a backlog document, so a cutoff
 * can be tested rather than assumed: a doc still inside its window has to
 * survive the sweep, which is only observable if the stub filters.
 *
 * Documents that don't carry the compared field pass straight through — the
 * logs and metrics fixtures identify themselves by id alone, and the metrics
 * query compares `__name__` against a plain string cutoff.
 */
function matchesCutoff(doc: BacklogDoc, where: unknown[] | undefined): boolean {
  if (!where) return true;
  const [field, op, value] = where as [string, string, { __ts?: number } | string];
  const fieldValue = doc[field] as { __ts?: number } | undefined;
  const cutoff = typeof value === 'object' ? value.__ts : undefined;
  if (fieldValue?.__ts === undefined || cutoff === undefined) return true;
  // Loud on purpose: retention only ever deletes STRICTLY older than the
  // cutoff, and a silent pass here would hide a route switched to '<='.
  if (op !== '<') throw new Error(`unexpected retention operator: ${op}`);
  return fieldValue.__ts < cutoff;
}

/**
 * Chainable query stub; terminal `.get()` yields `docs` and every subcollection
 * call is recorded so tests can assert the query shape.
 *
 * `docs` is a live backlog — each `.get()` CONSUMES a page, so repeated queries
 * drain. A stub that re-served the same page made a one-page-per-site
 * implementation indistinguishable from a draining one; that bug reached dev.
 * Documents the recorded `where` excludes are left in the backlog, so a test
 * can assert what SURVIVED as well as what went.
 */
function collectionStub(name: string, backlog: BacklogDoc[]) {
  const entry: { collection: string; where?: unknown[]; limit?: number } = { collection: name };
  queryLog.push(entry);
  let pageSize = Number.MAX_SAFE_INTEGER;
  const q = {
    where: (...args: unknown[]) => {
      entry.where = args;
      return q;
    },
    orderBy: () => q,
    limit: (n: number) => {
      entry.limit = n;
      pageSize = n;
      return q;
    },
    get: async () => {
      // Compact in place: matched docs move into the page, the rest stay in the
      // backlog under their original identity (tests hold a reference to it).
      const page: BacklogDoc[] = [];
      let kept = 0;
      for (const doc of backlog) {
        if (page.length < pageSize && matchesCutoff(doc, entry.where)) page.push(doc);
        else backlog[kept++] = doc;
      }
      backlog.length = kept;

      return {
        empty: page.length === 0,
        size: page.length,
        docs: page.map(d => ({ id: d.id, ref: docRef(d.id) })),
      };
    },
  };
  return q;
}

let siteLogs: BacklogDoc[] = [];
let siteTalonRuns: BacklogDoc[] = [];
let machineBuckets: BacklogDoc[] = [];
let machines: Array<{ id: string }> = [];

const DAY_MS = 24 * 60 * 60 * 1000;

/** A `startedAt` in the mocked `Timestamp` shape, `days` days in the past. */
function startedDaysAgo(days: number) {
  return { startedAt: { __ts: Date.now() - days * DAY_MS } };
}

const mockDb = {
  collection: (name: string) => {
    if (name === 'sites') return { get: mockSitesGet };
    if (name === 'webhook_deliveries') return deliveriesStub();
    return collectionStub(name, []);
  },
  // BulkWriter, not db.batch(): a 400-delete batch fails in real Firestore with
  // "Transaction too big".
  bulkWriter: () => bulkWriterStub(),
};

jest.mock('@/lib/firebase-admin', () => ({
  getAdminDb: () => mockDb,
}));

import {
  GET,
  METRICS_RETENTION_DAYS,
  LOGS_RETENTION_DAYS,
  TALON_RUNS_RETENTION_DAYS,
  WEBHOOK_DELIVERIES_RETENTION_DAYS,
} from '@/app/api/cron/retention/route';

function siteDoc(id: string) {
  return {
    id,
    ref: {
      collection: (name: string) => {
        if (name === 'logs') return collectionStub('logs', siteLogs);
        if (name === 'talon_runs') return collectionStub('talon_runs', siteTalonRuns);
        if (name === 'machines') {
          return {
            get: async () => ({
              docs: machines.map(m => ({
                id: m.id,
                ref: {
                  collection: () => collectionStub('metrics_history', machineBuckets),
                },
              })),
            }),
          };
        }
        return collectionStub(name, []);
      },
    },
  };
}

function request(secret?: string) {
  return new NextRequest('http://localhost/api/cron/retention', {
    headers: secret ? { 'x-cron-secret': secret } : {},
  });
}

describe('GET /api/cron/retention', () => {
  const originalSecret = process.env.CRON_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    queryLog.length = 0;
    siteLogs = [];
    siteTalonRuns = [];
    machineBuckets = [];
    machines = [];
    deliveries = [];
    deliveryWheres.length = 0;
    deliveryReads = 0;
    retriedOnError.length = 0;
    process.env.CRON_SECRET = 'cron-secret';
    mockSitesGet.mockResolvedValue({ docs: [] });
  });

  afterAll(() => {
    process.env.CRON_SECRET = originalSecret;
  });

  it('rejects a missing cron secret before reading anything', async () => {
    const res = await GET(request());
    expect(res.status).toBe(401);
    expect(mockSitesGet).not.toHaveBeenCalled();
  });

  it('rejects a wrong cron secret', async () => {
    const res = await GET(request('nope'));
    expect(res.status).toBe(401);
    expect(mockSitesGet).not.toHaveBeenCalled();
  });

  it('reports zero deletions when nothing is past retention', async () => {
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const res = await GET(request('cron-secret'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.deleted).toEqual({ metrics: 0, logs: 0, talonRuns: 0, webhookDeliveries: 0 });
    expect(body.truncated).toBe(false);
    expect(mockWriterDelete).not.toHaveBeenCalled();
  });

  it('deletes stale logs and metric buckets and reports the counts', async () => {
    siteLogs = [{ id: 'log1' }, { id: 'log2' }];
    machines = [{ id: 'm1' }];
    machineBuckets = [{ id: '2020-01-01-00' }, { id: '2020-01-01-01' }, { id: '2020-01-02' }];
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const res = await GET(request('cron-secret'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.deleted).toEqual({ metrics: 3, logs: 2, talonRuns: 0, webhookDeliveries: 0 });
    expect(mockWriterDelete).toHaveBeenCalledTimes(5);
    expect(body.retentionDays).toEqual({
      metrics: METRICS_RETENTION_DAYS,
      logs: LOGS_RETENTION_DAYS,
      talonRuns: TALON_RUNS_RETENTION_DAYS,
      webhookDeliveries: WEBHOOK_DELIVERIES_RETENTION_DAYS,
    });
  });

  it('uses a YYYY-MM-DD cutoff that sorts correctly against both bucket id shapes', async () => {
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });
    machines = [{ id: 'm1' }];

    const body = await (await GET(request('cron-secret'))).json();
    const cutoff: string = body.cutoffs.metricsBucket;

    // Contract from lib/metricsHistoryBuckets.ts: hourly ids are the daily id plus
    // '-HH', so lexicographic order must sort pre-cutoff hours below the cutoff
    // and same-day hours at or above it.
    expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const dayBefore = '2000-01-01';
    expect(`${dayBefore}-23` < cutoff).toBe(true);
    expect(`${cutoff}-00` < cutoff).toBe(false);
    expect(dayBefore < cutoff).toBe(true);
  });

  it('stops at the per-run ceiling and flags truncated', async () => {
    // One site holding far more than the 2000-doc whole-run budget.
    siteLogs = Array.from({ length: 5000 }, (_, i) => ({ id: `log${i}` }));
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const body = await (await GET(request('cron-secret'))).json();

    expect(body.truncated).toBe(true);
    expect(body.deleted.logs).toBe(2000);
  });

  it('drains a site across multiple pages in one run', async () => {
    // 900 stale logs: more than one 400-doc page, less than the 2000 budget. A
    // one-page-per-site implementation deletes 400 and still reports
    // truncated:false — stale data left behind under an all-clear.
    siteLogs = Array.from({ length: 900 }, (_, i) => ({ id: `log${i}` }));
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const body = await (await GET(request('cron-secret'))).json();

    expect(body.deleted.logs).toBe(900);
    expect(body.truncated).toBe(false);
    expect(siteLogs).toHaveLength(0);
  });

  it('drains metrics buckets across pages too', async () => {
    machines = [{ id: 'm1' }];
    machineBuckets = Array.from({ length: 750 }, (_, i) => ({
      id: `2020-01-01-${String(i).padStart(2, '0')}`,
    }));
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const body = await (await GET(request('cron-secret'))).json();

    expect(body.deleted.metrics).toBe(750);
    expect(body.truncated).toBe(false);
  });

  it('prunes talon runs past the window and leaves one inside it', async () => {
    // Literal day counts, NOT TALON_RUNS_RETENTION_DAYS ± 1: relative fixtures
    // slide with the constant, so a window quietly lowered to 100 days would
    // still pass. 400 is a privacy commitment — pin it here.
    siteTalonRuns = [
      { id: 'run-ancient', ...startedDaysAgo(500) },
      { id: 'run-stale', ...startedDaysAgo(401) },
      // Negative control: inside the window. A sweep that ignores the cutoff —
      // or shortens it — deletes this and breaks the retention promise.
      { id: 'run-young', ...startedDaysAgo(399) },
    ];
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const body = await (await GET(request('cron-secret'))).json();

    expect(body.deleted.talonRuns).toBe(2);
    expect(siteTalonRuns.map(r => r.id)).toEqual(['run-young']);
    expect(mockWriterDelete).toHaveBeenCalledTimes(2);
    expect(body.truncated).toBe(false);
    expect(body.cutoffs.talonRuns).toEqual(expect.any(String));
  });

  it('prunes talon runs by startedAt', async () => {
    siteTalonRuns = [{ id: 'run-stale', ...startedDaysAgo(500) }];
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    await GET(request('cron-secret'));

    const runsQuery = queryLog.find(q => q.collection === 'talon_runs');
    expect(runsQuery?.where?.[0]).toBe('startedAt');
    expect(runsQuery?.where?.[1]).toBe('<');
  });

  it('drains talon runs across multiple pages in one run', async () => {
    // Same shape as the logs page test: more than one 400-doc page, inside the
    // 2000 budget, so a one-page-per-site loop would under-delete silently.
    siteTalonRuns = Array.from({ length: 900 }, (_, i) => ({
      id: `run${i}`,
      ...startedDaysAgo(500),
    }));
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    const body = await (await GET(request('cron-secret'))).json();

    expect(body.deleted.talonRuns).toBe(900);
    expect(body.truncated).toBe(false);
    expect(siteTalonRuns).toHaveLength(0);
  });

  it('never sweeps talon config collections', async () => {
    siteTalonRuns = [{ id: 'run-stale', ...startedDaysAgo(500) }];
    machines = [{ id: 'm1' }];
    mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });

    await GET(request('cron-secret'));

    // `talons` and `talon_secrets` are configuration, not history: an idle talon
    // is still armed and its signing secret has no expiry.
    const swept = queryLog.map(q => q.collection);
    expect(swept).toContain('talon_runs');
    expect(swept).not.toContain('talons');
    expect(swept).not.toContain('talon_secrets');
  });

  describe('webhook delivery secrets', () => {
    function delivery(id: string, state: string, withSecret = true): DeliveryRecord {
      return { id, data: { state, siteId: 'site-a', ...(withSecret ? { secret: 'whsec_x' } : {}) }, updateTime: 1 };
    }

    it('clears the signing secret from ended deliveries and keeps a pending one', async () => {
      deliveries = [
        delivery('d-succeeded', 'succeeded'),
        delivery('d-failed', 'failed'),
        delivery('d-pending', 'pending'),
        delivery('d-cleared', 'succeeded', false),
      ];

      const body = await (await GET(request('cron-secret'))).json();

      const secrets = Object.fromEntries(deliveries.map(d => [d.id, d.data.secret]));
      expect(secrets).toEqual({
        'd-succeeded': undefined,
        'd-failed': undefined,
        'd-pending': 'whsec_x',
        'd-cleared': undefined,
      });
      expect(body.webhookSecretsCleared).toBe(2);
      // a record already without one is not written again
      expect(mockWriterUpdate).toHaveBeenCalledTimes(2);
      // a lone range on the secret, which the automatic single-field index serves
      expect(deliveryWheres.filter(([field]) => field === 'secret')).toEqual([['secret', '>', '']]);
      expect(body.truncated).toBe(false);
    });

    it('never reads a record cleared on an earlier run again', async () => {
      // the ended history a daily run would otherwise read through before reaching anything new
      deliveries = [
        ...Array.from({ length: 500 }, (_, i) => delivery(`a${String(i).padStart(4, '0')}`, 'succeeded', false)),
        ...Array.from({ length: 900 }, (_, i) => delivery(`b${String(i).padStart(4, '0')}`, 'succeeded')),
      ];

      const body = await (await GET(request('cron-secret'))).json();

      expect(deliveryReads).toBe(900);
      expect(body.webhookSecretsCleared).toBe(900);
      expect(deliveries.filter(d => d.data.secret !== undefined)).toHaveLength(0);
      expect(body.truncated).toBe(false);
    });

    it('reads past pending deliveries to the ended ones behind them', async () => {
      // more than a page still being sent, sorted first
      deliveries = [
        ...Array.from({ length: 450 }, (_, i) => delivery(`a${String(i).padStart(4, '0')}`, 'pending')),
        delivery('b-ended', 'failed'),
      ];

      const body = await (await GET(request('cron-secret'))).json();

      expect(body.webhookSecretsCleared).toBe(1);
      expect(deliveries.filter(d => d.data.secret !== undefined)).toHaveLength(450);
    });

    it('leaves a record the dispatcher wrote after the read, and does not retry it', async () => {
      // an overlapping pump can put a stale copy of an ended record back to pending,
      // and that copy signs its next attempt with the secret
      deliveries = [delivery('d-raced', 'failed'), delivery('d-ended', 'failed')];
      deliveries[0].writtenAfterRead = true;

      const body = await (await GET(request('cron-secret'))).json();

      expect(mockWriterUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'd-ended' }),
        { secret: '__FIELD_DELETE__' },
        { lastUpdateTime: 1 },
      );
      expect(deliveries[0].data.secret).toBe('whsec_x');
      expect(deliveries[1].data.secret).toBeUndefined();
      expect(retriedOnError).toEqual([false]);
      expect(body.webhookSecretsCleared).toBe(1);
    });

    it('stops at its per-run ceiling and flags truncated', async () => {
      deliveries = Array.from({ length: 2500 }, (_, i) => delivery(`d${String(i).padStart(4, '0')}`, 'failed'));

      const body = await (await GET(request('cron-secret'))).json();

      expect(body.webhookSecretsCleared).toBe(2000);
      expect(deliveries.filter(d => d.data.secret !== undefined)).toHaveLength(500);
      expect(body.truncated).toBe(true);
    });
  });

  describe('webhook delivery records', () => {
    /** a record created `days` days ago, in ms as every writer stores it. Literal days: 30 is a privacy commitment. */
    function deliveryDaysAgo(id: string, state: string, days: number): DeliveryRecord {
      return { id, data: { state, siteId: 'site-a', createdAt: Date.now() - days * DAY_MS }, updateTime: 1 };
    }

    it('deletes ended deliveries past 30 days and keeps a pending one and a younger one', async () => {
      deliveries = [
        deliveryDaysAgo('d-succeeded-old', 'succeeded', 31),
        deliveryDaysAgo('d-failed-old', 'failed', 90),
        // still being sent, however old
        deliveryDaysAgo('d-pending-old', 'pending', 60),
        // negative control: inside the window
        deliveryDaysAgo('d-failed-young', 'failed', 29),
      ];

      const body = await (await GET(request('cron-secret'))).json();

      expect(deliveries.map(d => d.id).sort()).toEqual(['d-failed-young', 'd-pending-old']);
      expect(body.deleted.webhookDeliveries).toBe(2);
      expect(body.retentionDays.webhookDeliveries).toBe(30);
      // a lone range on the creation time, which the automatic single-field index serves
      const ranges = deliveryWheres.filter(([field]) => field === 'createdAt');
      expect(ranges).toHaveLength(1);
      expect(ranges[0][1]).toBe('<');
      expect(body.truncated).toBe(false);
    });

    it('reads past old pending deliveries to the ended ones behind them', async () => {
      deliveries = [
        ...Array.from({ length: 450 }, (_, i) => deliveryDaysAgo(`a${String(i).padStart(4, '0')}`, 'pending', 60)),
        deliveryDaysAgo('b-ended', 'failed', 40),
      ];

      const body = await (await GET(request('cron-secret'))).json();

      expect(body.deleted.webhookDeliveries).toBe(1);
      expect(deliveries).toHaveLength(450);
    });

    it('spends the shared per-run budget and flags truncated', async () => {
      siteLogs = Array.from({ length: 1500 }, (_, i) => ({ id: `log${i}` }));
      mockSitesGet.mockResolvedValue({ docs: [siteDoc('site-a')] });
      deliveries = Array.from({ length: 900 }, (_, i) => deliveryDaysAgo(`d${String(i).padStart(4, '0')}`, 'succeeded', 45));

      const body = await (await GET(request('cron-secret'))).json();

      expect(body.deleted.logs).toBe(1500);
      expect(body.deleted.webhookDeliveries).toBe(500);
      expect(deliveries).toHaveLength(400);
      expect(body.truncated).toBe(true);
    });
  });
});
