/**
 * Server-side cascade for `DELETE /api/users/me` (security-boundary-migration wave 3.10
 * + CRIT-A6). Replaces the old client-side writeBatch in AuthContext.deleteAccount.
 *
 * Site handling: sole-owner sites go through `deleteSite`, the delete the site settings page
 * runs, so each goes whole: its billing stopped and its tridant id record removed (ADR 0018),
 * its agent tokens, fleet sessions and calls (ADR 0017), its hoot chats, share links and
 * webhook delivery records, config/{siteId}, the site doc with every subcollection (members,
 * webhooks and their secrets, talons, roosts, settings, machines, deployments, logs), its
 * screenshots, and a platform audit row naming the person.
 * The site route's SITE_DELETE check resolves through ownership, the same condition the
 * classifier below decides sole_owner by.
 * Member-only sites stay, without the person: `removeFromEverySite` removes their member
 * row on each as removing a member does, ending their swoop sessions there, and their
 * queued commands there are cancelled, best effort.
 * Owned-but-shared sites refuse with `needs_successor`
 * — ownership must be transferred first (mirrors the admin cascade's `orphan_sites` guard).
 * A sole-owner site a machine is switching into or out of refuses with `move_switching`, as
 * `deleteSite` does. Once the user doc is gone the account is unlinked from its tridant
 * organization, as the admin cascade does.
 *
 * Also drained so a self-deleted user leaves no residue: users/{uid}/{passkeys,
 * trustedDevices,verified_networks,api_keys}, top-level api_keys lookups, mfa_pending/{uid},
 * chats by userId, chat api conversations by ownerUid with their spilled messages and
 * follow-ups by userId (both best effort), the hoot share links they made (chat_shares by
 * createdBy), and Storage users/{uid}/*.
 * The Firebase Auth user is revoked + deleted server-side afterwards; the client's own
 * post-response deleteUser() raced that and should be dropped.
 *
 * Capability USER_SELF_DELETE; the route shim enforces self-only deletion.
 * The cascade's own drains chunk at BATCH_SIZE (100), under Firestore's 500-write batch
 * ceiling.
 * Idempotent via users/{userId}/account_deletion/operation: a repeat call replays a
 * completed outcome, or resumes a partial run (already-deleted docs simply don't show up
 * in the next scan, and a site is found by its owner as well as by sites[]), so the
 * cascade is eventually consistent.
 * `dryRun` runs the same scans + classification and reports counts without mutating.
 */

import { FieldValue, type CollectionReference, type Firestore } from 'firebase-admin/firestore';
import type { Auth } from 'firebase-admin/auth';
import type { Storage } from 'firebase-admin/storage';
import { deleteSite } from '@/lib/actions/deleteSite.server';
import { memberRowSiteIds, removeFromEverySite } from '@/lib/actions/removeSiteFromUser.server';
import { ALERT_DIGESTS, DIGEST_EVENTS } from '@/lib/alerts/digest.server';
import type { UserActor } from '@/lib/capabilities';
import { getAdminAuth, getAdminDb, getAdminStorage } from '@/lib/firebase-admin';
import { CHAT_CONVERSATIONS_COLLECTION, CHAT_MESSAGES_SUBCOLLECTION } from '@/lib/chatStorage.server';
import { FOLLOWUPS_COLLECTION } from '@/lib/hoot/followupStore.server';
import { CHAT_SHARES_COLLECTION, deleteChatShares } from '@/lib/hoot/shareStore.server';
import logger from '@/lib/logger';
import { switchingMoveForSite } from '@/lib/machineMoves.server';
import { cancelUserCommandsOnSites, unlinkTridantAccount } from '@/lib/userDeleteCascade.server';

/** Hard cap per Firestore batch — well under the 500-write limit. */
export const BATCH_SIZE = 100;

/** Subcollections under each owned site that the cascade counts; `deleteSite` takes them all. */
const SITE_SUBCOLLECTIONS = ['machines', 'deployments', 'logs'] as const;

export interface DeleteOwnAccountInput {
  /** The user deleting themselves. The route shim asserts this matches the session uid. */
  userId: string;
  /** When true, runs the scans and reports counts but performs no deletes. */
  dryRun?: boolean;
  /** Stable join key for the progress doc + audit row. */
  operationId: string;
  /**
   * The person: the platform audit row `deleteSite` writes for each site names them, and
   * they end their own swoop sessions on each site they leave.
   */
  actor: UserActor;
  /** The request's correlation id, so those rows join the self-delete's own. */
  correlationId?: string;
  /** Test seam — production omits. */
  db?: Firestore;
  /** Test seam — production omits. */
  auth?: Auth | null;
  /** Test seam — production omits. */
  storage?: Storage | null;
  /** Test seam for `Date.now()`. */
  now?: () => number;
}

/** Per-site classification used by both the dry-run preview and the live cascade. */
export type SiteClassification =
  | { siteId: string; kind: 'sole_owner' }
  | { siteId: string; kind: 'member'; ownerUid: string | null }
  | { siteId: string; kind: 'missing' };

export type DeleteOwnAccountResult =
  | {
      kind: 'needs_successor';
      userId: string;
      operationId: string;
      ownedSharedSites: string[];
      /** What each of `ownedSharedSites` is called (its name, else its id), in the same order. */
      ownedSharedSiteNames: string[];
    }
  | {
      kind: 'move_switching';
      userId: string;
      operationId: string;
      /** A sole-owner site a machine is switching into or out of; `deleteSite` refuses it. */
      siteId: string;
      /** What it is called: its name, else its id. */
      siteName: string;
      direction: 'into' | 'out of';
    }
  | {
      kind: 'ok';
      userId: string;
      operationId: string;
      /** Whether this invocation actually performed deletes (false in dry-run + replay). */
      performed: boolean;
      /** True when an earlier completed run was replayed (no work this call). */
      alreadyCompleted: boolean;
      dryRun: boolean;
      /** Sites the cascade visited: users/{userId}.sites[] and the sites the person owns. */
      sites: string[];
      /** Per-site classification — sole_owner / member / missing. */
      siteClassification: SiteClassification[];
      /** Per-path doc-delete counts. Same shape for live runs and dry-runs. */
      deletedCounts: {
        machines: number;
        deployments: number;
        logs: number;
        sites: number;
        users: number;
        memberSitesRemoved: number;
        passkeys: number;
        trustedDevices: number;
        verifiedNetworks: number;
        apiKeys: number;
        apiKeyLookups: number;
        mfaPending: number;
        alertDigests: number;
        agentRefreshTokens: number;
        chats: number;
        chatMessages: number;
        chatShares: number;
        /** chat api conversations the person owned, on any site, and the older messages under them. */
        conversations: number;
        conversationMessages: number;
        followups: number;
        storageObjects: number;
      };
      /** Whether the Firebase Auth user record was revoked + deleted (live runs only). */
      authRevoked: boolean;
      /** Firestore paths that were (or would be) deleted, ordered as deleted. */
      deletedPaths: string[];
    };

interface SiteScanCounts {
  machines: number;
  deployments: number;
  logs: number;
}

interface CascadeContext {
  db: Firestore;
  auth: Auth | null;
  storage: Storage | null;
  now: () => number;
  dryRun: boolean;
  deletedPaths: string[];
  userId: string;
}

function emptyCounts(): SiteScanCounts {
  return { machines: 0, deployments: 0, logs: 0 };
}

function emptyDeletedCounts() {
  return {
    machines: 0,
    deployments: 0,
    logs: 0,
    sites: 0,
    users: 0,
    memberSitesRemoved: 0,
    passkeys: 0,
    trustedDevices: 0,
    verifiedNetworks: 0,
    apiKeys: 0,
    apiKeyLookups: 0,
    mfaPending: 0,
    alertDigests: 0,
    agentRefreshTokens: 0,
    chats: 0,
    chatMessages: 0,
    chatShares: 0,
    conversations: 0,
    conversationMessages: 0,
    followups: 0,
    storageObjects: 0,
  };
}

/**
 * Page through a query by document name in chunks of BATCH_SIZE, adding each path to
 * `paths`. Read-only: it counts what `deleteSite` takes, which reports no counts. Returns
 * docs seen.
 */
async function scanQuery(query: FirebaseFirestore.Query, paths: string[]): Promise<number> {
  let total = 0;
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  for (;;) {
    let page = query.orderBy('__name__').limit(BATCH_SIZE);
    if (lastDoc) page = page.startAfter(lastDoc);

    const snap = await page.get();
    for (const doc of snap.docs) paths.push(doc.ref.path);
    total += snap.size;

    if (snap.size < BATCH_SIZE) break;
    lastDoc = snap.docs[snap.docs.length - 1] ?? null;
    if (!lastDoc) break;
  }
  return total;
}

/** Drain a flat subcollection under `users/{uid}`. Returns docs deleted (counted in dry-run). */
async function drainUserSubcollection(
  ctx: CascadeContext,
  subName: string,
): Promise<number> {
  return drainCollection(ctx, ctx.db.collection('users').doc(ctx.userId).collection(subName));
}

/** Drain one flat collection in chunks of BATCH_SIZE. Returns docs deleted (counted in dry-run). */
async function drainCollection(
  ctx: CascadeContext,
  colRef: CollectionReference,
): Promise<number> {
  let total = 0;

  if (ctx.dryRun) {
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    for (;;) {
      let query = colRef.orderBy('__name__').limit(BATCH_SIZE);
      if (lastDoc) query = query.startAfter(lastDoc);

      const snap = await query.get();
      if (snap.empty) break;

      for (const doc of snap.docs) {
        ctx.deletedPaths.push(`${colRef.path}/${doc.id}`);
      }
      total += snap.size;

      if (snap.size < BATCH_SIZE) break;
      lastDoc = snap.docs[snap.docs.length - 1] ?? null;
      if (!lastDoc) break;
    }
    return total;
  }

  for (;;) {
    const snap = await colRef.limit(BATCH_SIZE).get();
    if (snap.empty) break;

    const batch = ctx.db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
      ctx.deletedPaths.push(`${colRef.path}/${doc.id}`);
    }
    await batch.commit();

    total += snap.size;
    if (snap.size < BATCH_SIZE) break;
  }

  return total;
}

/**
 * Drain api_key subcollection docs and sweep the matching top-level `api_keys/{keyHash}`
 * lookups — hard-deleted rather than revoked, since the user is going away entirely.
 */
async function drainApiKeys(
  ctx: CascadeContext,
): Promise<{ apiKeys: number; apiKeyLookups: number }> {
  const colRef = ctx.db
    .collection('users')
    .doc(ctx.userId)
    .collection('api_keys');
  let apiKeys = 0;
  let apiKeyLookups = 0;

  // Collect keyHashes BEFORE deleting the subcollection docs so the top-level lookup
  // table can still be swept. Paged to bound memory.
  const keyHashes: string[] = [];

  // 1) Enumerate keyHashes (both live + dry-run).
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
  for (;;) {
    let query = colRef.orderBy('__name__').limit(BATCH_SIZE);
    if (lastDoc) query = query.startAfter(lastDoc);
    const snap = await query.get();
    if (snap.empty) break;
    for (const doc of snap.docs) {
      const data = doc.data() ?? {};
      if (typeof data.keyHash === 'string') keyHashes.push(data.keyHash);
    }
    if (snap.size < BATCH_SIZE) break;
    lastDoc = snap.docs[snap.docs.length - 1] ?? null;
    if (!lastDoc) break;
  }

  // 2) Drain the subcollection.
  apiKeys = await drainUserSubcollection(ctx, 'api_keys');

  // 3) Sweep the lookup table; a missing lookup (key predates the table) is tolerated.
  for (let i = 0; i < keyHashes.length; i += BATCH_SIZE) {
    const slice = keyHashes.slice(i, i + BATCH_SIZE);
    if (ctx.dryRun) {
      for (const hash of slice) {
        ctx.deletedPaths.push(`api_keys/${hash}`);
        apiKeyLookups += 1;
      }
      continue;
    }
    const batch = ctx.db.batch();
    for (const hash of slice) {
      batch.delete(ctx.db.collection('api_keys').doc(hash));
      ctx.deletedPaths.push(`api_keys/${hash}`);
      apiKeyLookups += 1;
    }
    try {
      await batch.commit();
    } catch (err) {
      logger.warn('[deleteOwnAccount] api_keys lookup batch delete partial-failed', {
        context: 'deleteOwnAccount',
        data: {
          userId: ctx.userId,
          err: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }

  return { apiKeys, apiKeyLookups };
}

/**
 * Delete docs matching a query on a top-level collection (chats by `userId`). Firestore
 * does not cascade subcollections, so callers pass `drainSubcollection='messages'` for
 * chats. Returns docs deleted (or counted). Reads only the refs: a chat or a conversation
 * runs to about 1 MB.
 */
async function drainQueryWhereEquals(
  ctx: CascadeContext,
  collectionPath: string,
  fieldName: string,
  value: string,
  options?: { drainSubcollection?: string },
): Promise<{ deleted: number; subDeleted: number }> {
  const colRef = ctx.db.collection(collectionPath);
  let deleted = 0;
  let subDeleted = 0;

  for (;;) {
    const snap = await colRef
      .where(fieldName, '==', value)
      .select()
      .limit(BATCH_SIZE)
      .get();
    if (snap.empty) break;

    // Drain subcollection first (if requested) so child docs go before parents.
    if (options?.drainSubcollection) {
      for (const doc of snap.docs) {
        for (;;) {
          const subSnap = await doc.ref
            .collection(options.drainSubcollection)
            .limit(BATCH_SIZE)
            .get();
          if (subSnap.empty) break;

          if (ctx.dryRun) {
            for (const subDoc of subSnap.docs) {
              ctx.deletedPaths.push(
                `${collectionPath}/${doc.id}/${options.drainSubcollection}/${subDoc.id}`,
              );
            }
            subDeleted += subSnap.size;
            if (subSnap.size < BATCH_SIZE) break;
            // dry-run pagination terminator: empty docs ref so a mock can't spin forever.
            break;
          }

          const batch = ctx.db.batch();
          for (const subDoc of subSnap.docs) {
            batch.delete(subDoc.ref);
            ctx.deletedPaths.push(
              `${collectionPath}/${doc.id}/${options.drainSubcollection}/${subDoc.id}`,
            );
          }
          await batch.commit();
          subDeleted += subSnap.size;
          if (subSnap.size < BATCH_SIZE) break;
        }
      }
    }

    if (ctx.dryRun) {
      for (const doc of snap.docs) {
        ctx.deletedPaths.push(`${collectionPath}/${doc.id}`);
      }
      deleted += snap.size;
      if (snap.size < BATCH_SIZE) break;
      // Dry-run doesn't mutate, so a re-query returns the same page — exit after one page.
      break;
    }

    const batch = ctx.db.batch();
    for (const doc of snap.docs) {
      batch.delete(doc.ref);
      ctx.deletedPaths.push(`${collectionPath}/${doc.id}`);
    }
    await batch.commit();
    deleted += snap.size;
    if (snap.size < BATCH_SIZE) break;
  }

  return { deleted, subDeleted };
}

/**
 * Delete `alert_digests/{uid}`: the queued digest rows, then the state doc with
 * any stored digest body. Returns docs deleted (counted in dry-run).
 */
async function drainAlertDigest(ctx: CascadeContext): Promise<number> {
  const stateRef = ctx.db.collection(ALERT_DIGESTS).doc(ctx.userId);
  const rows = await drainCollection(ctx, stateRef.collection(DIGEST_EVENTS));
  const state = await stateRef.get();
  if (!state.exists) return rows;
  ctx.deletedPaths.push(`${ALERT_DIGESTS}/${ctx.userId}`);
  if (!ctx.dryRun) await stateRef.delete();
  return rows + 1;
}

/** Delete `mfa_pending/{uid}`. Returns 1 if the doc existed, else 0. */
async function deleteMfaPending(ctx: CascadeContext): Promise<number> {
  const ref = ctx.db.collection('mfa_pending').doc(ctx.userId);
  const snap = await ref.get().catch(() => null);
  if (!snap || !snap.exists) return 0;
  ctx.deletedPaths.push(`mfa_pending/${ctx.userId}`);
  if (!ctx.dryRun) {
    try {
      await ref.delete();
    } catch (err) {
      logger.warn('[deleteOwnAccount] mfa_pending delete failed (non-fatal)', {
        context: 'deleteOwnAccount',
        data: {
          userId: ctx.userId,
          err: err instanceof Error ? err.message : String(err),
        },
      });
      return 0;
    }
  }
  return 1;
}

/** Delete every Storage object under `users/{uid}/`. Returns files deleted (0 if unconfigured). */
async function drainUserStorage(ctx: CascadeContext): Promise<number> {
  if (!ctx.storage) return 0;
  try {
    const bucket = ctx.storage.bucket();
    const prefix = `users/${ctx.userId}/`;
    const [files] = await bucket.getFiles({ prefix });
    if (files.length === 0) return 0;

    for (const f of files) {
      ctx.deletedPaths.push(`storage://${bucket.name}/${f.name}`);
    }
    if (!ctx.dryRun) {
      await bucket.deleteFiles({ prefix, force: true });
    }
    return files.length;
  } catch (err) {
    logger.warn('[deleteOwnAccount] storage drain failed (non-fatal)', {
      context: 'deleteOwnAccount',
      data: {
        userId: ctx.userId,
        err: err instanceof Error ? err.message : String(err),
      },
    });
    return 0;
  }
}

/**
 * Revoke + delete the Firebase Auth user. True on success or already-absent (idempotent);
 * false on transient failure — surface it but don't block, the Firestore cascade is done.
 */
async function revokeAndDeleteAuthUser(ctx: CascadeContext): Promise<boolean> {
  if (!ctx.auth) return false;
  try {
    await ctx.auth.revokeRefreshTokens(ctx.userId);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code !== 'auth/user-not-found') {
      logger.warn('[deleteOwnAccount] revokeRefreshTokens failed (non-fatal)', {
        context: 'deleteOwnAccount',
        data: {
          userId: ctx.userId,
          code,
          err: err instanceof Error ? err.message : String(err),
        },
      });
    }
  }
  try {
    await ctx.auth.deleteUser(ctx.userId);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'auth/user-not-found') {
      // Already gone — treat as success.
      return true;
    }
    logger.warn('[deleteOwnAccount] deleteUser failed', {
      context: 'deleteOwnAccount',
      data: {
        userId: ctx.userId,
        code,
        err: err instanceof Error ? err.message : String(err),
      },
    });
    return false;
  }
}

/**
 * Classify each siteId (`users/{uid}.sites[]` and the sites the person owns) as sole_owner /
 * member / missing.
 * Also returns `ownedSharedSites` (owner AND other members exist) so the caller can
 * refuse with `needs_successor`, and what each owned site is called, for a refusal's copy.
 */
async function classifySites(
  ctx: CascadeContext,
  siteIds: string[],
): Promise<{
  classification: SiteClassification[];
  ownedSharedSites: string[];
  ownedSiteNames: Map<string, string>;
}> {
  const classification: SiteClassification[] = [];
  const ownedSharedSites: string[] = [];
  const ownedSiteNames = new Map<string, string>();

  for (const siteId of siteIds) {
    const siteRef = ctx.db.collection('sites').doc(siteId);
    const snap = await siteRef.get();
    if (!snap.exists) {
      classification.push({ siteId, kind: 'missing' });
      continue;
    }
    const data = snap.data() ?? {};
    const owner = typeof data.owner === 'string' ? data.owner : null;
    if (owner !== ctx.userId) {
      classification.push({ siteId, kind: 'member', ownerUid: owner });
      continue;
    }
    ownedSiteNames.set(siteId, typeof data.name === 'string' && data.name.trim() ? data.name.trim() : siteId);
    // Owner case: one page of `users where sites array-contains siteId` suffices — we only
    // need to know whether ANY other member exists, not enumerate them.
    const otherMembers = await ctx.db
      .collection('users')
      .where('sites', 'array-contains', siteId)
      .limit(2)
      .get();
    const hasOther = otherMembers.docs.some((d) => d.id !== ctx.userId);
    if (hasOther) {
      ownedSharedSites.push(siteId);
      // Record the classification for the audit trail; this branch never reaches the cascade.
      classification.push({ siteId, kind: 'member', ownerUid: ctx.userId });
    } else {
      classification.push({ siteId, kind: 'sole_owner' });
    }
  }

  return { classification, ownedSharedSites, ownedSiteNames };
}

export async function deleteOwnAccount(
  input: DeleteOwnAccountInput,
): Promise<DeleteOwnAccountResult> {
  if (!input.userId || typeof input.userId !== 'string') {
    throw new Error('userId is required');
  }
  if (!input.operationId || typeof input.operationId !== 'string') {
    throw new Error('operationId is required');
  }

  const db = input.db ?? getAdminDb();
  // Auth + Storage resolved lazily; tests inject overrides (including `null` to opt out).
  const auth =
    input.auth === undefined
      ? (() => {
          try {
            return getAdminAuth();
          } catch {
            return null;
          }
        })()
      : input.auth;
  const storage =
    input.storage === undefined
      ? (() => {
          try {
            return getAdminStorage();
          } catch {
            return null;
          }
        })()
      : input.storage;
  const now = input.now ?? (() => Date.now());
  const dryRun = Boolean(input.dryRun);

  const userRef = db.collection('users').doc(input.userId);
  const progressRef = userRef.collection('account_deletion').doc('operation');
  const deletedPaths: string[] = [];

  const ctx: CascadeContext = {
    db,
    auth,
    storage,
    now,
    dryRun,
    deletedPaths,
    userId: input.userId,
  };

  // 0. Idempotency / replay check
  if (!dryRun) {
    const progressSnap = await progressRef.get().catch(() => null);
    if (progressSnap && progressSnap.exists) {
      const data = progressSnap.data() ?? {};
      if (data.completedAt && data.operationId === input.operationId) {
        const recordedSites = Array.isArray(data.sites)
          ? (data.sites as unknown[]).filter(
              (s): s is string => typeof s === 'string',
            )
          : [];
        const counts = (data.deletedCounts as Record<string, unknown>) ?? {};
        return {
          kind: 'ok',
          userId: input.userId,
          operationId: input.operationId,
          performed: false,
          alreadyCompleted: true,
          dryRun: false,
          sites: recordedSites,
          siteClassification: Array.isArray(data.siteClassification)
            ? (data.siteClassification as SiteClassification[])
            : [],
          deletedCounts: {
            ...emptyDeletedCounts(),
            machines: numberOr0(counts.machines),
            deployments: numberOr0(counts.deployments),
            logs: numberOr0(counts.logs),
            sites: numberOr0(counts.sites),
            users: numberOr0(counts.users),
            memberSitesRemoved: numberOr0(counts.memberSitesRemoved),
            passkeys: numberOr0(counts.passkeys),
            trustedDevices: numberOr0(counts.trustedDevices),
            verifiedNetworks: numberOr0(counts.verifiedNetworks),
            apiKeys: numberOr0(counts.apiKeys),
            apiKeyLookups: numberOr0(counts.apiKeyLookups),
            mfaPending: numberOr0(counts.mfaPending),
            alertDigests: numberOr0(counts.alertDigests),
            agentRefreshTokens: numberOr0(counts.agentRefreshTokens),
            chats: numberOr0(counts.chats),
            chatMessages: numberOr0(counts.chatMessages),
            chatShares: numberOr0(counts.chatShares),
            conversations: numberOr0(counts.conversations),
            conversationMessages: numberOr0(counts.conversationMessages),
            followups: numberOr0(counts.followups),
            storageObjects: numberOr0(counts.storageObjects),
          },
          authRevoked: Boolean(data.authRevoked),
          deletedPaths: Array.isArray(data.deletedPaths)
            ? (data.deletedPaths as unknown[]).filter(
                (s): s is string => typeof s === 'string',
              )
            : [],
        };
      }
    }
  }

  // 1. Read the user doc for the sites[] list
  const userSnap = await userRef.get();
  if (!userSnap.exists) {
    return {
      kind: 'ok',
      userId: input.userId,
      operationId: input.operationId,
      performed: false,
      alreadyCompleted: true,
      dryRun,
      sites: [],
      siteClassification: [],
      deletedCounts: emptyDeletedCounts(),
      authRevoked: false,
      deletedPaths: [],
    };
  }
  const userData = userSnap.data() ?? {};
  const userSites = Array.isArray(userData.sites)
    ? (userData.sites as unknown[]).filter(
        (s): s is string => typeof s === 'string',
      )
    : [];
  // the sites the person owns join sites[], found as the admin cascade finds them: sites[]
  // can miss one, and deleteSite takes a site off its members' sites[] before the site's
  // tree goes, so a retry after a failure there finds it only by its owner
  const owned = await db.collection('sites').where('owner', '==', input.userId).get();
  const sites = [...new Set([...userSites, ...owned.docs.map((doc) => doc.id)])];

  // 2. Classify sites; refuse on owned-shared
  const { classification, ownedSharedSites, ownedSiteNames } = await classifySites(ctx, sites);
  const siteName = (siteId: string) => ownedSiteNames.get(siteId) ?? siteId;
  if (ownedSharedSites.length > 0) {
    return {
      kind: 'needs_successor',
      userId: input.userId,
      operationId: input.operationId,
      ownedSharedSites,
      ownedSharedSiteNames: ownedSharedSites.map(siteName),
    };
  }

  // 2a. deleteSite refuses a site a machine is switching into or out of: its agent holds
  // only the target's tokens by then. asked of every site first, so a refusal deletes nothing
  for (const entry of classification) {
    if (entry.kind !== 'sole_owner') continue;
    const switching = await switchingMoveForSite(db, entry.siteId);
    if (switching) {
      const direction = switching.targetSiteId === entry.siteId ? 'into' : 'out of';
      return moveSwitching(input, entry.siteId, siteName(entry.siteId), direction);
    }
  }

  // 3. Stamp the progress doc in-flight (live runs only)
  if (!dryRun) {
    try {
      await progressRef.set(
        {
          operationId: input.operationId,
          userId: input.userId,
          startedAt: FieldValue.serverTimestamp(),
          startedAtMs: now(),
          sites,
          siteClassification: classification,
          status: 'in_progress',
        },
        { merge: true },
      );
    } catch (err) {
      logger.warn(
        '[deleteOwnAccount] progress doc write failed (non-fatal — continuing)',
        {
          context: 'deleteOwnAccount',
          data: {
            userId: input.userId,
            operationId: input.operationId,
            err: err instanceof Error ? err.message : String(err),
          },
        },
      );
    }
  }

  // 4. Per-site cascade: sole-owner sites are counted, then go through deleteSite; member
  // sites stay, counted for the audit, and step 4a takes the person off them.
  const totals: SiteScanCounts = emptyCounts();
  let sitesDeleted = 0;
  let memberSitesRemoved = 0;
  let agentRefreshTokens = 0;

  for (const entry of classification) {
    if (entry.kind === 'missing') continue;
    if (entry.kind === 'member') {
      memberSitesRemoved += 1;
      continue;
    }
    for (const sub of SITE_SUBCOLLECTIONS) {
      totals[sub] += await scanQuery(db.collection('sites').doc(entry.siteId).collection(sub), deletedPaths);
    }
    // by site, never by who paired the machine: a token the person made on a site they
    // don't own belongs to that site, and an agent refused a refresh unpairs
    agentRefreshTokens += await scanQuery(
      db.collection('agent_refresh_tokens').where('siteId', '==', entry.siteId),
      deletedPaths,
    );
    if (!dryRun) {
      const deleted = await deleteSite(
        {
          auditActor: `user:${input.userId}`,
          endpoint: '/api/users/me',
          method: 'DELETE',
          actor: input.actor,
          correlationId: input.correlationId,
        },
        { siteId: entry.siteId, db },
      );
      // a move that began switching since step 2a. a site another delete took first is
      // gone all the same
      if (deleted.kind === 'move_switching') {
        return moveSwitching(input, entry.siteId, siteName(entry.siteId), deleted.direction);
      }
    }
    deletedPaths.push(`config/${entry.siteId}`);
    deletedPaths.push(`site_ids/${entry.siteId}`);
    deletedPaths.push(`sites/${entry.siteId}`);
    sitesDeleted += 1;
  }

  // 4a. The person's member rows on the sites that stay; a site deleted above took its own.
  // After the sites, so a refusal there leaves the account on every site it had, and
  // before the user doc, which removeMember writes. Never refuses: see removeFromEverySite.
  let memberRowSites: string[];
  if (dryRun) {
    const soleOwned = new Set(classification.filter((e) => e.kind === 'sole_owner').map((e) => e.siteId));
    memberRowSites = (await memberRowSiteIds(db, input.userId)).filter((siteId) => !soleOwned.has(siteId));
  } else {
    memberRowSites = await removeFromEverySite(
      { auditActor: `user:${input.userId}`, actor: input.actor, endpoint: '/api/users/me', method: 'DELETE' },
      { uid: input.userId, db },
    );
  }
  for (const siteId of memberRowSites) deletedPaths.push(`sites/${siteId}/members/${input.userId}`);
  // their queued commands there, as removing someone from a site cancels them. best effort
  if (!dryRun && memberRowSites.length > 0) {
    await bestEffort(input.userId, 'queued command cancel', () =>
      cancelUserCommandsOnSites(input.userId, memberRowSites),
    );
  }

  // 5. User-scoped subcollections + cross-collection sweeps
  const passkeys = await drainUserSubcollection(ctx, 'passkeys');
  // Drain device-trust records too, else a stale trust cookie could skip MFA for a later
  // account re-created under the same uid.
  const trustedDevices = await drainUserSubcollection(ctx, 'trustedDevices');
  // the networks swoop control was verified from: asn and timestamps, nothing to keep
  const verifiedNetworks = await drainUserSubcollection(ctx, 'verified_networks');
  const { apiKeys, apiKeyLookups } = await drainApiKeys(ctx);
  const mfaPending = await deleteMfaPending(ctx);
  const alertDigests = await drainAlertDigest(ctx);
  // the person's follow-ups, before the chats so none fires a turn into one being deleted,
  // and their chat api conversations with the older messages each spilled, on every site.
  // best effort: a drain that fails is logged and the delete goes on
  const noneDrained = { deleted: 0, subDeleted: 0 };
  const followups =
    (await bestEffort(ctx.userId, 'follow-ups drain', () =>
      drainQueryWhereEquals(ctx, FOLLOWUPS_COLLECTION, 'userId', ctx.userId),
    )) ?? noneDrained;
  const conversations =
    (await bestEffort(ctx.userId, 'conversations drain', () =>
      drainQueryWhereEquals(ctx, CHAT_CONVERSATIONS_COLLECTION, 'ownerUid', ctx.userId, {
        drainSubcollection: CHAT_MESSAGES_SUBCOLLECTION,
      }),
    )) ?? noneDrained;
  const chats = await drainQueryWhereEquals(ctx, 'chats', 'userId', ctx.userId, {
    drainSubcollection: 'messages',
  });
  // a share holds its own copy of the conversation, so it goes with the chats, through the
  // helper the admin delete and the site delete use. the public page answers a missing link
  // as it does a revoked one
  let chatShares: number;
  if (dryRun) {
    chatShares = await scanQuery(
      db.collection(CHAT_SHARES_COLLECTION).where('createdBy', '==', ctx.userId),
      deletedPaths,
    );
  } else {
    const sharePaths = await deleteChatShares(db, 'createdBy', ctx.userId);
    deletedPaths.push(...sharePaths);
    chatShares = sharePaths.length;
  }
  const storageObjects = await drainUserStorage(ctx);

  // 6. Delete the user doc
  let usersDeleted = 0;
  if (!dryRun) {
    await userRef.delete();
    // after the delete, so an account whose delete failed keeps its link.
    await unlinkTridantAccount(input.userId);
  }
  deletedPaths.push(`users/${input.userId}`);
  usersDeleted = 1;

  // 7. Revoke + delete the Firebase Auth user
  let authRevoked = false;
  if (!dryRun) {
    authRevoked = await revokeAndDeleteAuthUser(ctx);
  }

  const deletedCounts = {
    machines: totals.machines,
    deployments: totals.deployments,
    logs: totals.logs,
    sites: sitesDeleted,
    users: usersDeleted,
    memberSitesRemoved,
    passkeys,
    trustedDevices,
    verifiedNetworks,
    apiKeys,
    apiKeyLookups,
    mfaPending,
    alertDigests,
    agentRefreshTokens,
    chats: chats.deleted,
    chatMessages: chats.subDeleted,
    chatShares,
    conversations: conversations.deleted,
    conversationMessages: conversations.subDeleted,
    followups: followups.deleted,
    storageObjects,
  };

  // 8. Stamp the progress doc completed
  if (!dryRun) {
    try {
      await progressRef.set(
        {
          operationId: input.operationId,
          userId: input.userId,
          completedAt: FieldValue.serverTimestamp(),
          completedAtMs: now(),
          status: 'completed',
          sites,
          siteClassification: classification,
          deletedCounts,
          authRevoked,
          deletedPaths: deletedPaths.slice(0, 200),
        },
        { merge: true },
      );
    } catch (err) {
      logger.warn(
        '[deleteOwnAccount] progress doc completion stamp failed (non-fatal)',
        {
          context: 'deleteOwnAccount',
          data: {
            userId: input.userId,
            operationId: input.operationId,
            err: err instanceof Error ? err.message : String(err),
          },
        },
      );
    }
  }

  return {
    kind: 'ok',
    userId: input.userId,
    operationId: input.operationId,
    performed: !dryRun,
    alreadyCompleted: false,
    dryRun,
    sites,
    siteClassification: classification,
    deletedCounts,
    authRevoked,
    deletedPaths,
  };
}

function moveSwitching(
  input: DeleteOwnAccountInput,
  siteId: string,
  siteName: string,
  direction: 'into' | 'out of',
): DeleteOwnAccountResult {
  return { kind: 'move_switching', userId: input.userId, operationId: input.operationId, siteId, siteName, direction };
}

/** Run one step, logging a failure instead of throwing it, so it never refuses the delete. */
async function bestEffort<T>(userId: string, what: string, step: () => Promise<T>): Promise<T | undefined> {
  try {
    return await step();
  } catch (err) {
    logger.warn(`[deleteOwnAccount] ${what} failed (non-fatal)`, {
      context: 'deleteOwnAccount',
      data: { userId, err: err instanceof Error ? err.message : String(err) },
    });
    return undefined;
  }
}

function numberOr0(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}
