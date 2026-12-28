/**
 * roost upload orchestrator.
 * hash → /api/chunks/check → /api/chunks/upload-urls → parallel PUTs via uploadQueue →
 * /api/roosts/{id}/versions. No Uppy, no tus: the IndexedDB-backed queue gives tab-close
 * recovery, the chunker is off-main-thread, and dedup happens at the check step.
 */

import { type VersionFileEntry, type NamedBlob, VERSION_MEDIA_TYPE } from './chunking';
import { buildVersion } from './versionBuilder';
import { openIndexedDBStore } from './uploadQueue.idb';
import { runUploadQueue, type QueueStore } from './uploadQueue';

export type UploadPhase =
  | 'idle'
  | 'hashing'
  | 'checking'
  | 'uploading'
  | 'finalizing'
  | 'done'
  | 'error';

export interface UploadProgress {
  phase: UploadPhase;
  /** Fraction 0..1 — bytes hashed so far vs total to hash. Populated during `hashing`. */
  hashFraction?: number;
  /** Fraction 0..1 — bytes uploaded vs total bytes to upload. Populated during `uploading`. */
  uploadFraction?: number;
  /** Human-readable status line. */
  message?: string;
}

export interface UploadFolderOptions {
  siteId: string;
  roostId: string;
  files: NamedBlob[];
  /** Human-readable name — shown on the /roost page. */
  name: string;
  /** Machine IDs to dispatch sync_pull to once the version finalises. */
  targets: string[];
  /** Optional per-machine extract path override (falls back to ~/Documents/Owlette/). */
  extractPath?: string;
  /** Optional commit-message style description (≤500 chars, plaintext). */
  description?: string;
  onProgress?: (p: UploadProgress) => void;
  signal?: AbortSignal;
  /** Override stores for tests — prod uses openIndexedDBStore per-session. */
  queueStore?: QueueStore;
  fetchFn?: typeof fetch;
}

export interface UploadResult {
  versionId: string;
  versionNumber: number;
  currentVersionId: string;
  previousVersionId: string | null;
  /** Bytes that actually transferred after dedup. */
  uploadedBytes: number;
  /** Total version bytes (upload + already-present). */
  totalBytes: number;
}

/** Error thrown by the orchestrator with a `.phase` indicating where it happened. */
export class RoostUploadError extends Error {
  constructor(
    message: string,
    public readonly phase: UploadPhase,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'RoostUploadError';
  }
}

/** Resolves with the persisted version pointer; rejects with `RoostUploadError` per phase. */
export async function uploadFolder(
  opts: UploadFolderOptions,
): Promise<UploadResult> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const report = (p: UploadProgress) => opts.onProgress?.(p);

  // 1. hash — in a Web Worker (versionBuilder.ts); hashing a 100 GB folder on the main
  // thread visibly janks the dashboard. Main thread only takes progress ticks.
  report({ phase: 'hashing', message: 'reading + hashing your roost' });
  let entries: VersionFileEntry[];
  try {
    entries = await buildVersion(opts.files, {
      signal: opts.signal,
      onProgress: (p) =>
        report({
          phase: 'hashing',
          hashFraction: p.bytesTotal > 0 ? p.bytesHashed / p.bytesTotal : 0,
          message: p.currentFilePath
            ? `hashing ${p.currentFilePath}`
            : 'hashing…',
        }),
    });
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new RoostUploadError(
      `hash phase failed: ${(err as Error).message}`,
      'hashing',
      err,
    );
  }

  if (entries.length === 0) {
    throw new RoostUploadError(
      'no files to upload (all files were zero bytes or rejected)',
      'hashing',
    );
  }

  const totalBytes = entries.reduce((n, e) => n + e.size, 0);
  const allHashes = new Set<string>();
  const chunkSize = new Map<string, number>();
  for (const entry of entries) {
    for (const c of entry.chunks) {
      allHashes.add(c.hash);
      chunkSize.set(c.hash, c.size);
    }
  }

  // 2. check — server caps at 1000 hashes/request (MAX_HASHES_PER_REQUEST in
  // web/app/api/_shared.ts, 400 beyond that). 500 leaves headroom and keeps a transient
  // failure to one batch.
  report({ phase: 'checking', message: 'checking what is already uploaded' });
  let missing: string[];
  try {
    const allHashesArr = [...allHashes];
    const missingBatches = await batchedHashRequest(
      allHashesArr,
      async (batch) => {
        const res = await fetchFn('/api/chunks/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ siteId: opts.siteId, hashes: batch }),
          signal: opts.signal,
        });
        if (!res.ok) throw await toProblem(res, 'check');
        const body = (await res.json()) as { missing?: string[] };
        return Array.isArray(body.missing) ? body.missing : [];
      },
    );
    missing = missingBatches.flat();
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new RoostUploadError(
      `check phase failed: ${(err as Error).message}`,
      'checking',
      err,
    );
  }

  // 3. upload the missing chunks.
  let uploadedBytes = 0;
  if (missing.length > 0) {
    let urls: Record<string, string>;
    try {
      // Same batching as /check above.
      const urlBatches = await batchedHashRequest(missing, async (batch) => {
        const res = await fetchFn('/api/chunks/upload-urls', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `roost-${opts.siteId}-${opts.roostId}-${Date.now()}`,
          },
          body: JSON.stringify({ siteId: opts.siteId, hashes: batch }),
          signal: opts.signal,
        });
        if (!res.ok) throw await toProblem(res, 'upload-urls');
        const body = (await res.json()) as { urls?: Record<string, string> };
        return body.urls ?? {};
      });
      urls = Object.assign({}, ...urlBatches);
    } catch (err) {
      if (isAbort(err)) throw err;
      throw new RoostUploadError(
        `signed-url phase failed: ${(err as Error).message}`,
        'uploading',
        err,
      );
    }

    // One task per missing chunk, carrying the signed URL and the already-sliced bytes —
    // a retry needs no re-hash and no re-seek.
    const store =
      opts.queueStore ??
      openIndexedDBStore(`roost-upload-${opts.siteId}-${opts.roostId}`);

    for (const hash of missing) {
      const url = urls[hash];
      if (!url) {
        throw new RoostUploadError(
          `server did not return a signed URL for chunk ${hash.slice(0, 12)}…`,
          'uploading',
        );
      }
      const bytes = locateChunkBytes(opts.files, entries, hash);
      if (!bytes) {
        throw new RoostUploadError(
          `chunk ${hash.slice(0, 12)}… not found in input files (dedup index miss)`,
          'uploading',
        );
      }
      const size = chunkSize.get(hash) ?? bytes.size;
      await store.put({
        id: hash,
        state: 'pending',
        attempt: 0,
        payload: { url, bytes },
        updatedAt: Date.now(),
        sizeBytes: size,
      });
    }

    report({ phase: 'uploading', uploadFraction: 0, message: 'uploading chunks' });

    const result = await runUploadQueue(
      store,
      async (task) => {
        const { url, bytes } = task.payload as { url: string; bytes: Blob };
        const res = await fetchFn(url, {
          method: 'PUT',
          body: bytes,
          signal: opts.signal,
        });
        if (!res.ok) {
          throw new Error(`PUT ${task.id.slice(0, 12)}… → ${res.status}`);
        }
      },
      {
        concurrency: 4,
        signal: opts.signal,
        onProgress: (s) => {
          uploadedBytes = s.bytesSucceeded;
          report({
            phase: 'uploading',
            uploadFraction: s.bytesTotal > 0 ? s.bytesSucceeded / s.bytesTotal : 0,
            message: `${s.succeeded}/${s.total} chunks uploaded`,
          });
        },
      },
    );

    if (result.aborted) {
      throw new RoostUploadError('upload canceled', 'uploading');
    }
    if (result.failed > 0) {
      throw new RoostUploadError(
        `${result.failed} chunk upload(s) failed after retry cap`,
        'uploading',
      );
    }
  }

  // 4. finalize.
  report({ phase: 'finalizing', message: 'publishing version' });
  const versionBody = buildOciVersion(entries);
  let body: {
    versionId?: string;
    versionNumber?: number;
    currentVersionId?: string;
    previousVersionId?: string | null;
  };
  try {
    const res = await fetchFn(`/api/roosts/${encodeURIComponent(opts.roostId)}/versions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': `roost-finalize-${opts.siteId}-${opts.roostId}-${Date.now()}`,
      },
      body: JSON.stringify({
        siteId: opts.siteId,
        version: versionBody,
        name: opts.name,
        targets: opts.targets,
        ...(opts.extractPath ? { extractPath: opts.extractPath } : {}),
        ...(opts.description ? { description: opts.description } : {}),
      }),
      signal: opts.signal,
    });
    if (!res.ok) throw await toProblem(res, 'finalize');
    body = await res.json();
  } catch (err) {
    if (isAbort(err)) throw err;
    throw new RoostUploadError(
      `finalize phase failed: ${(err as Error).message}`,
      'finalizing',
      err,
    );
  }

  if (!body.versionId) {
    throw new RoostUploadError(
      'finalize returned no versionId',
      'finalizing',
    );
  }

  report({ phase: 'done', message: 'done' });
  return {
    versionId: body.versionId,
    versionNumber: typeof body.versionNumber === 'number' ? body.versionNumber : 0,
    currentVersionId: body.currentVersionId ?? body.versionId,
    previousVersionId: body.previousVersionId ?? null,
    uploadedBytes,
    totalBytes,
  };
}

/** Slice the bytes for `hash` out of the original blob without re-hashing. First match wins —
 * dedup means the same bytes can appear in several entries. */
export function locateChunkBytes(
  files: readonly NamedBlob[],
  entries: readonly VersionFileEntry[],
  hash: string,
): Blob | null {
  const byPath = new Map<string, Blob>();
  for (const f of files) byPath.set(f.path, f.blob as unknown as Blob);
  for (const entry of entries) {
    const blob = byPath.get(entry.path);
    if (!blob) continue;
    let offset = 0;
    for (const chunk of entry.chunks) {
      if (chunk.hash === hash) {
        return blob.slice(offset, offset + chunk.size);
      }
      offset += chunk.size;
    }
  }
  return null;
}

function buildOciVersion(entries: VersionFileEntry[]) {
  // Content-identifying fields ONLY. createdAt/createdBy/siteId/name used to sit in
  // `config`, and a wall-clock timestamp in the hashed body gave byte-identical uploads
  // different version IDs, defeating version-level dedup. They already live on the
  // Firestore version subdoc. `config: {}` satisfies agent-side sync_version validation,
  // which only requires a dict.
  return {
    schemaVersion: 2,
    mediaType: VERSION_MEDIA_TYPE,
    config: {},
    files: entries,
  };
}

/** Unwrap an RFC 7807 problem+json body into an Error, so callers see `detail` instead of
 * "HTTP 400". */
async function toProblem(res: Response, context: string): Promise<Error> {
  try {
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('json')) {
      const body = (await res.json()) as { title?: string; detail?: string };
      return new Error(
        `${context}: ${body.detail ?? body.title ?? `HTTP ${res.status}`}`,
      );
    }
  } catch {
    /* fall through to generic */
  }
  return new Error(`${context}: HTTP ${res.status}`);
}

function isAbort(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message === 'aborted')
  );
}

/** Server cap is MAX_HASHES_PER_REQUEST=1000 (web/app/api/_shared.ts); half that leaves room
 * for a future cap reduction and limits the cost of one failed batch. */
const HASH_BATCH_SIZE = 500;

/**
 * Run `fn` over `HASH_BATCH_SIZE` slices SEQUENTIALLY: presign mint and the R2 HEADs behind
 * /chunks/check scale with batch count, and a large roost would otherwise hit the edge with
 * ~20 concurrent presign bursts. ~5-10s wall time for 10k hashes.
 */
async function batchedHashRequest<R>(
  items: readonly string[],
  fn: (batch: string[]) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const out: R[] = [];
  for (let i = 0; i < items.length; i += HASH_BATCH_SIZE) {
    out.push(await fn(items.slice(i, i + HASH_BATCH_SIZE)));
  }
  return out;
}
