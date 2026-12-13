import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { archiveBucket, archiveDay, readAuditRows, type ArchiveTarget } from '../src/auditArchive';

const date = new Date('2026-12-12T05:15:00Z');
function memory(last: string | null = null) {
  const stored = new Map<string, Buffer>();
  return {
    stored,
    async lastEnd() { return last; },
    async put(key: string, bytes: Buffer) {
      if (stored.has(key)) assert.deepEqual(stored.get(key), bytes);
      stored.set(key, bytes);
      if (key.endsWith('.json')) last = JSON.parse(bytes.toString()).end;
    },
  } satisfies ArchiveTarget & { stored: Map<string, Buffer> };
}

describe('independent audit copy', () => {
  it('backfills the first time, chunks records, and only commits after all copies', async () => {
    const target = memory();
    const result = await archiveDay(target, date, async function* (start, end) {
      assert.equal(start, null);
      assert.equal(end, Date.parse('2026-12-12'));
      for (let n = 0; n < 3; n++) yield { n };
    }, 10);
    assert.equal(result.records, 3);
    const files = [...target.stored];
    assert.equal(files.length, 4);
    assert.deepEqual(files.slice(0, 3).map(([, bytes]) => JSON.parse(gunzipSync(bytes).toString()).n), [0, 1, 2]);
    const manifest = JSON.parse(files[3][1].toString());
    assert.equal(manifest.parts.length, 3);
    assert.equal(manifest.records, 3);
    assert.equal((await archiveDay(target, date, () => assert.fail('should not read twice'))).repeated, true);
  });

  it('does not advance the watermark on a partial read, even after writing a chunk', async () => {
    const target = memory('2026-12-09');
    await assert.rejects(archiveDay(target, date, async function* () {
      yield 1; yield 2; throw new Error('incomplete');
    }, 1), /incomplete/);
    assert.equal(target.stored.size, 1);
    assert.equal(await target.lastEnd(), '2026-12-09');
    await archiveDay(target, date, async function* (from) {
      assert.equal(from, Date.parse('2026-12-09'));
      yield 1; yield 2;
    }, 1);
    assert.equal(target.stored.size, 3);
    assert.equal(await target.lastEnd(), '2026-12-12');
  });

  it('records a quiet day but never swallows a storage failure', async () => {
    const target = memory();
    const none = async function* () { /* no new records */ };
    await assert.rejects(archiveDay({ ...target, put: async () => { throw new Error('write failed'); } },
      date, none), /write failed/);
    assert.equal((await archiveDay(target, date, none)).records, 0);
    assert.equal(await target.lastEnd(), '2026-12-12');
  });

  it('uses create-only writes, accepting a retry only with identical stored bytes', async () => {
    const file = {
      async save(_bytes: Buffer, opts: { preconditionOpts: { ifGenerationMatch: number } }) {
        assert.equal(opts.preconditionOpts.ifGenerationMatch, 0);
        throw Object.assign(new Error('already written'), { code: 412 });
      },
      async download() { return [Buffer.from('good')]; },
    };
    const target = archiveBucket({ file: () => file } as unknown as Parameters<typeof archiveBucket>[0]);
    await target.put('batch', Buffer.from('good'));
    await assert.rejects(target.put('batch', Buffer.from('different')), /read-back/);
  });
});

it('archives both site shapes and global events across midnight', {
  skip: !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? ''),
}, async () => {
  const app = initializeApp({ projectId: 'demo-archive' }, 'archive-test');
  try {
    const db = getFirestore(app);
    const boundary = Date.parse('2026-12-11');
    const fields = [
      ['sites/site/audit_log/old', { timestamp: Timestamp.fromMillis(boundary - 1) }],
      ['sites/site/audit_log/site', { timestamp: Timestamp.fromMillis(boundary) }],
      ['sites/_platform/audit_log/chain', { recordedAt: boundary }],
      ['global/audit_log/entries/global', { timestamp: Timestamp.fromMillis(boundary + 1) }],
      ['global/audit_log/entries/next', { timestamp: Timestamp.fromMillis(boundary + 86400000) }],
      ['unrelated/id/entries/other', { timestamp: Timestamp.fromMillis(boundary) }],
      ['global/audit_log/entries/login', { timestamp: Timestamp.fromMillis(boundary), capability: 'AUTH_SIGN_IN' }],
      ['global/audit_log/entries/second', { timestamp: Timestamp.fromMillis(boundary), capability: 'AUTH_SECOND_FACTOR' }],
      ['global/audit_log/entries/limited', { timestamp: Timestamp.fromMillis(boundary), deleteAt: Timestamp.now() }],
      ['sites/site/audit_log/limited', { timestamp: Timestamp.fromMillis(boundary), expiresAt: Timestamp.now() }],
    ] as const;
    for (const [path, data] of fields) await db.doc(path).set(data);
    const collect = async (from: number | null) => {
      const ids: string[] = [];
      for await (const row of readAuditRows(db, from, boundary + 86400000)) ids.push(row.path.split('/').pop()!);
      return ids.sort();
    };
    assert.deepEqual(await collect(null), ['chain', 'global', 'old', 'site']);
    assert.deepEqual(await collect(boundary), ['chain', 'global', 'site']);
  } finally {
    await deleteApp(app);
  }
});
