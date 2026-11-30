/**
 * GET /api/cron/retention — deletes time-series data past its retention window.
 * This is what actually enforces the privacy policy's §6 commitment.
 *
 * Prunes `metrics_history/{bucketId}` by document-id range (bucket ids encode
 * UTC time, so no timestamp field and no composite index needed; the hourly
 * `YYYY-MM-DD-HH` and legacy daily `YYYY-MM-DD` shapes sort correctly against
 * a `YYYY-MM-DD` cutoff), `sites/{siteId}/logs` by indexed `timestamp`, and
 * `sites/{siteId}/talon_runs` by indexed `startedAt`.
 *
 * Only HISTORY is swept. `sites/{siteId}/talons` and `sites/{siteId}/talon_secrets`
 * are configuration — a talon that has not fired in 400 days is still armed, and
 * deleting its webhook signing secret would silently break the next fire — so
 * neither is ever touched here.
 *
 * It also deletes `webhook_deliveries` records that have ended (succeeded or failed)
 * past their 30-day window, the history the deliveries list shows, and clears
 * `secret` from the ended ones still inside it. A record keeps its subscription's
 * signing secret only so the dispatcher can re-sign its retries
 * (functions/src/webhookDispatch.ts); once it has ended nothing sends it again, and
 * a manual retry signs with the subscription's current secret. A pending record is
 * left alone either way: the dispatcher is still sending it.
 *
 * NOT a Firestore TTL policy: TTL needs an `expireAt` on every document, i.e.
 * changing every write path plus a backfill. This runs on cron-job.org.
 *
 * Bounded: each collection drains page by page, oldest-first, until empty or
 * MAX_DELETES_PER_RUN is spent (MAX_SECRET_CLEARS_PER_RUN for the delivery
 * secrets). Hitting a budget is the ONLY thing that sets
 * `truncated: true` — that flag is how an operator knows stale data remains,
 * so anything that can leave documents behind while reporting `false`
 * reintroduces the silent-underdelivery bug this job was written to remove.
 */

import { NextRequest, NextResponse } from 'next/server';
import { cronSecretMatches } from '@/lib/secretMatches.server';
import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getAdminDb } from '@/lib/firebase-admin';
import { formatDayBucketId } from '@/lib/metricsHistoryBuckets';

/**
 * Retention windows in days. A PUBLIC COMMITMENT mirrored in privacy policy §6
 * — the constant and the policy text move together.
 *
 * 400, not 365: MetricsDetailPanel's "year" range is exactly `now - 365 days`
 * (useHistoricalMetrics.getStartDate), so anything lower silently truncates
 * the chart, and 365 exactly would sit the oldest bucket on the deletion
 * boundary between cron runs. The extra ~5 weeks keeps the year view backed.
 */
export const METRICS_RETENTION_DAYS = 400;
export const LOGS_RETENTION_DAYS = 400;
export const TALON_RUNS_RETENTION_DAYS = 400;
/** The deliveries list shows the last 30 days (webhooks/[webhookId]/deliveries/route.ts). */
export const WEBHOOK_DELIVERIES_RETENTION_DAYS = 30;

/** Ceiling on documents removed per invocation, across every swept collection. */
const MAX_DELETES_PER_RUN = 2_000;
/** Documents fetched per query. Not a commit size — see deleteRefs(). */
const QUERY_PAGE_SIZE = 400;
/** Retry budget per document before a delete is counted as failed. */
const MAX_WRITE_ATTEMPTS = 5;
/** The delivery states the dispatcher never sends again. */
const ENDED_DELIVERY_STATES: readonly unknown[] = ['succeeded', 'failed'];
/** Ceiling on delivery records whose secret is cleared per invocation. */
const MAX_SECRET_CLEARS_PER_RUN = 2_000;
/** gRPC codes for a record written or deleted since it was read: skipped, never retried. */
const NOT_FOUND = 5;
const FAILED_PRECONDITION = 9;

function isEndedDelivery(state: unknown): boolean {
  return ENDED_DELIVERY_STATES.includes(state);
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * Delete `refs` via BulkWriter, NOT db.batch(): a batched commit of 400 deletes
 * failed in production with `3 INVALID_ARGUMENT: Transaction too big` — the
 * 500-writes-per-commit figure is a ceiling and the backend counts more than
 * one unit per document. Returns the count actually removed, so a partial
 * failure shrinks the total instead of inflating it.
 */
async function deleteRefs(
  db: FirebaseFirestore.Firestore,
  refs: FirebaseFirestore.DocumentReference[]
): Promise<number> {
  if (refs.length === 0) return 0;

  const writer = db.bulkWriter();
  let failed = 0;

  writer.onWriteError(error => {
    if (error.failedAttempts < MAX_WRITE_ATTEMPTS) return true;
    failed += 1;
    console.error(
      `[retention] gave up deleting ${error.documentRef.path}: ${error.message}`
    );
    return false;
  });

  for (const ref of refs) {
    // Rejects once onWriteError stops retrying — already counted above, so
    // swallow it to avoid an unhandled rejection.
    void writer.delete(ref).catch(() => undefined);
  }

  await writer.close();
  return refs.length - failed;
}

/**
 * Clear `secret` from each delivery record, each write guarded by the update time it
 * was read at. The dispatcher writes a whole record back with `set()`, and an
 * overlapping pump can put a stale copy of an ended one back to pending, which signs
 * its next attempt with the secret: a record written since the read is left alone.
 * Returns the count cleared.
 */
async function clearSecrets(
  db: FirebaseFirestore.Firestore,
  docs: FirebaseFirestore.QueryDocumentSnapshot[]
): Promise<number> {
  if (docs.length === 0) return 0;

  const writer = db.bulkWriter();
  let failed = 0;

  writer.onWriteError(error => {
    const changed = error.code === FAILED_PRECONDITION || error.code === NOT_FOUND;
    if (!changed && error.failedAttempts < MAX_WRITE_ATTEMPTS) return true;
    failed += 1;
    if (!changed) {
      console.error(`[retention] gave up clearing ${error.documentRef.path}: ${error.message}`);
    }
    return false;
  });

  for (const doc of docs) {
    void writer
      .update(doc.ref, { secret: FieldValue.delete() }, { lastUpdateTime: doc.updateTime })
      .catch(() => undefined);
  }

  await writer.close();
  return docs.length - failed;
}

export async function GET(request: NextRequest) {
  if (!cronSecretMatches(request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const db = getAdminDb();
    const metricsCutoffBucket = formatDayBucketId(daysAgo(METRICS_RETENTION_DAYS));
    const logsCutoff = Timestamp.fromDate(daysAgo(LOGS_RETENTION_DAYS));
    const talonRunsCutoff = Timestamp.fromDate(daysAgo(TALON_RUNS_RETENTION_DAYS));
    const webhookDeliveriesCutoffMs = daysAgo(WEBHOOK_DELIVERIES_RETENTION_DAYS).getTime();

    let budget = MAX_DELETES_PER_RUN;
    let metricsDeleted = 0;
    let logsDeleted = 0;
    let talonRunsDeleted = 0;

    const sites = await db.collection('sites').get();

    for (const site of sites.docs) {
      if (budget <= 0) break;

      // Drain in pages, not one page per site: a single page left older data
      // behind while still reporting truncated:false.
      while (budget > 0) {
        const pageSize = Math.min(budget, QUERY_PAGE_SIZE);
        const staleLogs = await site.ref
          .collection('logs')
          .where('timestamp', '<', logsCutoff)
          .orderBy('timestamp', 'asc')
          .limit(pageSize)
          .get();

        if (staleLogs.empty) break;

        const removed = await deleteRefs(db, staleLogs.docs.map(d => d.ref));
        logsDeleted += removed;
        budget -= removed;

        // A short page means the collection is drained for this cutoff.
        if (staleLogs.size < pageSize) break;
      }

      // Talon run history, same drain shape as logs. `startedAt` is present on
      // every run doc — executions and the `pending` deferral crumbs alike (see
      // TalonRunDoc) — so nothing escapes the sweep by lacking the field.
      while (budget > 0) {
        const pageSize = Math.min(budget, QUERY_PAGE_SIZE);
        const staleRuns = await site.ref
          .collection('talon_runs')
          .where('startedAt', '<', talonRunsCutoff)
          .orderBy('startedAt', 'asc')
          .limit(pageSize)
          .get();

        if (staleRuns.empty) break;

        const removed = await deleteRefs(db, staleRuns.docs.map(d => d.ref));
        talonRunsDeleted += removed;
        budget -= removed;

        if (staleRuns.size < pageSize) break;
      }

      if (budget <= 0) break;

      const machines = await site.ref.collection('machines').get();
      for (const machine of machines.docs) {
        if (budget <= 0) break;

        while (budget > 0) {
          const pageSize = Math.min(budget, QUERY_PAGE_SIZE);
          const staleBuckets = await machine.ref
            .collection('metrics_history')
            .where(FieldPath.documentId(), '<', metricsCutoffBucket)
            .orderBy(FieldPath.documentId(), 'asc')
            .limit(pageSize)
            .get();

          if (staleBuckets.empty) break;

          const removed = await deleteRefs(db, staleBuckets.docs.map(d => d.ref));
          metricsDeleted += removed;
          budget -= removed;

          if (staleBuckets.size < pageSize) break;
        }
      }
    }

    // Ended delivery records past their window, from the same budget. A lone range on
    // `createdAt`, which every writer stores in ms (roostWebhooks.server.ts, the retry
    // route, functions/src/webhookDispatch.ts), served by its automatic single-field
    // index as the health check's range is (healthChecks.server.ts). A pending one is
    // skipped and stays matched, so pages go on by cursor past it.
    let webhookDeliveriesDeleted = 0;
    let lastDelivery: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (budget > 0) {
      const pageSize = Math.min(budget, QUERY_PAGE_SIZE);
      let query = db
        .collection('webhook_deliveries')
        .where('createdAt', '<', webhookDeliveriesCutoffMs)
        .orderBy('createdAt', 'asc')
        .select('state', 'createdAt')
        .limit(pageSize);
      if (lastDelivery) query = query.startAfter(lastDelivery);
      const page = await query.get();

      const ended = page.docs.filter(doc => isEndedDelivery(doc.get('state')));
      const removed = await deleteRefs(db, ended.map(d => d.ref));
      webhookDeliveriesDeleted += removed;
      budget -= removed;

      if (page.size < pageSize) break;
      lastDelivery = page.docs[page.docs.length - 1];
    }

    // Ended delivery records' secrets. Only the records still holding one are read, so
    // a cleared record is never read again: a lone range on `secret`, which its
    // automatic single-field index serves (firestore.indexes.json has no override for
    // webhook_deliveries). Pending ones hold theirs to sign retries and are skipped
    // here. The cursor takes the range field's value from the last snapshot, so the
    // projection keeps `secret` beside `state`.
    let secretBudget = MAX_SECRET_CLEARS_PER_RUN;
    let webhookSecretsCleared = 0;
    let last: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    while (secretBudget > 0) {
      let query = db
        .collection('webhook_deliveries')
        .where('secret', '>', '')
        .select('state', 'secret')
        .limit(QUERY_PAGE_SIZE);
      if (last) query = query.startAfter(last);
      const page = await query.get();

      const ended = page.docs
        .filter(doc => isEndedDelivery(doc.get('state')))
        .slice(0, secretBudget);
      webhookSecretsCleared += await clearSecrets(db, ended);
      secretBudget -= ended.length;

      if (page.size < QUERY_PAGE_SIZE) break;
      last = page.docs[page.docs.length - 1];
    }

    const truncated = budget <= 0 || secretBudget <= 0;
    console.log(
      `[retention] metrics=${metricsDeleted} logs=${logsDeleted} ` +
        `talonRuns=${talonRunsDeleted} webhookDeliveries=${webhookDeliveriesDeleted} ` +
        `webhookSecrets=${webhookSecretsCleared} truncated=${truncated}`
    );

    return NextResponse.json({
      ok: true,
      deleted: {
        metrics: metricsDeleted,
        logs: logsDeleted,
        talonRuns: talonRunsDeleted,
        webhookDeliveries: webhookDeliveriesDeleted,
      },
      webhookSecretsCleared,
      cutoffs: {
        metricsBucket: metricsCutoffBucket,
        logs: logsCutoff.toDate().toISOString(),
        talonRuns: talonRunsCutoff.toDate().toISOString(),
        webhookDeliveries: new Date(webhookDeliveriesCutoffMs).toISOString(),
      },
      retentionDays: {
        metrics: METRICS_RETENTION_DAYS,
        logs: LOGS_RETENTION_DAYS,
        talonRuns: TALON_RUNS_RETENTION_DAYS,
        webhookDeliveries: WEBHOOK_DELIVERIES_RETENTION_DAYS,
      },
      // true => ceiling hit, older data remains; next run resumes oldest-first.
      truncated,
    });
  } catch (error) {
    console.error('[retention] failed:', error);
    return NextResponse.json({ error: 'Retention sweep failed' }, { status: 500 });
  }
}
