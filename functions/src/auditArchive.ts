/** Daily, independent copy of both Owlette audit streams. The manifest is the
 * checkpoint. An interrupted run leaves only immutable, reusable data chunks. */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { getFirestore, Timestamp, type Firestore, type Query, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { info } from 'firebase-functions/logger';
import { projectID } from 'firebase-functions/params';
import { onSchedule } from 'firebase-functions/v2/scheduler';

// Start a separate history for archives that exclude short-lived records.
const PREFIX = 'audit/v2/';
const MANIFESTS = PREFIX + 'manifests/';
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Bucket = ReturnType<ReturnType<typeof getStorage>['bucket']>;

export interface ArchiveTarget {
  lastEnd(): Promise<string | null>;
  put(name: string, bytes: Buffer): Promise<void>;
}

export function archiveBucket(bucket: Bucket): ArchiveTarget {
  return {
    async lastEnd() {
      // Only one tiny manifest per day. This also finds the last good checkpoint
      // after multiple missed days, without relying on mutable application state.
      const [files] = await bucket.getFiles({ prefix: MANIFESTS, fields: 'nextPageToken,items(name)' });
      const names = files.map(f => f.name.slice(MANIFESTS.length))
        .filter(name => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
      const last = names[names.length - 1];
      if (!last) return null;
      const [bytes] = await bucket.file(MANIFESTS + last).download();
      const manifest = JSON.parse(bytes.toString());
      if (manifest.end + '.json' !== last || !Array.isArray(manifest.parts)) {
        throw new Error('Invalid audit checkpoint');
      }
      return manifest.end;
    },
    async put(name, bytes) {
      const file = bucket.file(name);
      try {
        await file.save(bytes, {
          resumable: false,
          validation: 'crc32c',
          preconditionOpts: { ifGenerationMatch: 0 },
          contentType: name.endsWith('.gz') ? 'application/gzip' : 'application/json',
        });
      } catch (err) {
        // A retry can find a previous attempt's exact object. Never overwrite.
        if ((err as { code?: number }).code !== 412) throw err;
      }
      const [copy] = await file.download();
      if (!copy.equals(bytes)) throw new Error('Audit archive read-back failed');
    },
  };
}

const toDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export async function archiveDay(
  target: ArchiveTarget,
  scheduled: Date,
  read: (start: number | null, end: number) => AsyncIterable<unknown>,
  batchBytes = 4 * 1024 * 1024,
) {
  const end = toDate(scheduled.getTime());
  const start = await target.lastEnd();
  if (start && start > end) throw new Error('Audit checkpoint is ahead of the scheduled run');
  if (start === end) return { end, repeated: true, records: 0 };
  const parts: { name: string; sha256: string; records: number }[] = [];
  let records = 0;
  let lines: string[] = [];
  let size = 0;
  async function flush() {
    if (!lines.length) return;
    const compressed = gzipSync(lines.join(''));
    const digest = sha256(compressed);
    const name = `${PREFIX}records/${end}/${digest}.ndjson.gz`;
    await target.put(name, compressed);
    parts.push({ name, sha256: digest, records: lines.length });
    lines = [];
    size = 0;
  }
  for await (const row of read(start ? Date.parse(start) : null, Date.parse(end))) {
    const line = JSON.stringify(row) + '\n';
    if (size + Buffer.byteLength(line) > batchBytes) await flush();
    lines.push(line);
    size += Buffer.byteLength(line);
    records++;
  }
  await flush();
  await target.put(MANIFESTS + end + '.json', Buffer.from(JSON.stringify({ start, end, records, parts })));
  return { end, repeated: false, records };
}

export async function* readAuditRows(db: Firestore, start: number | null, end: number) {
  const sites = await db.collection('sites').listDocuments();
  const collections = [db.collection('global/audit_log/entries'), ...sites.map(site => site.collection('audit_log'))];
  for (const collection of collections) {
    // Two shapes share audit_log. The decision records use Firestore timestamps.
    // The chained records use integer milliseconds. The first pass includes
    // legacy records too, using their creation time when neither field exists.
    const queries: Query[] = [];
    if (start === null) {
      queries.push(collection);
    } else {
      queries.push(collection.where('timestamp', '>=', Timestamp.fromMillis(start))
        .where('timestamp', '<', Timestamp.fromMillis(end)));
      if (collection.id === 'audit_log') {
        queries.push(collection.where('recordedAt', '>=', start).where('recordedAt', '<', end));
      }
    }
    for (const [index, query] of queries.entries()) {
      // Firestore emits QueryDocumentSnapshots in object mode, while the Node
      // declarations describe the underlying stream as bytes.
      const docs = query.stream() as unknown as AsyncIterable<QueryDocumentSnapshot>;
      for await (const doc of docs) {
        const data = doc.data();
        // Sign-in and MFA history share the platform collection. Their 400-day
        // lifetime and any other explicit expiry take priority over the archive.
        if ('deleteAt' in data || 'expiresAt' in data ||
            data.capability === 'AUTH_SIGN_IN' || data.capability === 'AUTH_SECOND_FACTOR') continue;
        if (index === 1 && data.timestamp instanceof Timestamp) continue;
        if (start === null) {
          const time = data.timestamp instanceof Timestamp ? data.timestamp.toMillis()
            : typeof data.recordedAt === 'number' ? data.recordedAt : doc.createTime.toMillis();
          if (time >= end) continue;
        }
        yield { path: doc.ref.path, created: doc.createTime, updated: doc.updateTime, data };
      }
    }
  }
}

export const exportAuditDaily = onSchedule({
  schedule: '15 5 * * *',
  timeZone: 'UTC',
  retryCount: 3,
  minBackoffSeconds: 120,
  timeoutSeconds: 540,
  memory: '512MiB',
  maxInstances: 1,
  concurrency: 1,
  serviceAccount: projectID.equals('owlette-prod-90a12').thenElse(
    'audit-archive@owlette-prod-90a12.iam.gserviceaccount.com',
    'audit-archive@owlette-dev-3838a.iam.gserviceaccount.com',
  ),
}, async (event) => {
  const project = projectID.value();
  if (!['owlette-prod-90a12', 'owlette-dev-3838a'].includes(project)) {
    throw new Error('Missing audit archive configuration for this project');
  }
  const target = archiveBucket(getStorage().bucket(`${project}-audit-archive`));
  const result = await archiveDay(target, new Date(event.scheduleTime),
    (start, end) => readAuditRows(getFirestore(), start, end));
  info('Verified daily audit archive', { event: 'owlette_audit_archive_complete', ...result });
});
