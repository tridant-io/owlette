import { NextRequest, NextResponse } from 'next/server';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import {
  checkRateLimit,
  deviceCodePollMissRateLimit,
  deviceCodePollRateLimit,
  getClientIp,
  pairPhrasePollRateLimit,
  peekRateLimit,
} from '@/lib/rateLimit';
import { applyRateLimitCounters, rateLimitedResponse } from '@/lib/withRateLimit';
import { mintAgentIdToken, newRefreshToken } from '@/lib/agentCredentials.server';
import { apiError } from '@/lib/apiErrorResponse';
import { emitMutation } from '@/lib/auditLogClient';
import { DEVICE_CODE_WRAP_VERSION } from '@/lib/deviceCodeCrypto';
import { normalizePairPhrase } from '@/lib/pairPhrases';
import {
  ensureAgentAuthUser,
  fleetSenderOnSite,
  machineLimitRefusal,
  machineOnSite,
  recordPairing,
  sanitizeMachineId,
  stampPairing,
} from '@/lib/pairingPlan.server';

const MINT_CLAIM_LEASE_MS = 60_000;

/**
 * POST /api/agent/auth/device-code/poll — agent polls for authorization.
 * 202 pending · 200 authorized · 402 machine limit `{ error }` (a code refused at
 * authorize, or a deferred mint the site's plan has no slot for) · 409 `{ error }`
 * a deferred mint for a machine already on the site that the code neither names nor
 * allows with `replaceAnyMachine`, which never covers a sender in the site's fleet
 * grant (the phrase is left unused) · 410 expired · 404 unknown code · 429
 * `rate_limited` with `Retry-After`: the code's `deviceCodePollRateLimit`, the caller
 * IP's `deviceCodePollMissRateLimit` (device codes that found nothing), or for a phrase
 * poll the caller IP's `pairPhrasePollRateLimit`, is spent.
 *
 * rate limited per device code, not per ip: a venue pairs its machines from one
 * address, and the installer stops at its first 429. a phrase is guessable, so
 * phrase polls keep a per-ip cap of their own.
 *
 * Audits `site_mutated` / `machine.pair` when a deferred mint issues credentials,
 * as the user who authorized the code, with `existingMachine` and `replaceAnyMachine`.
 * The interactive mint is audited at authorize.
 *
 * Body is one of:
 * - deviceCode — interactive flow, preferred; the 200 carries
 *   `{ encryptedCredentials (base64 iv||tag||ciphertext), wrapVersion: 'v1',
 *   phrase (HKDF salt, equal to the doc id) }`.
 * - pairPhrase — accepted ONLY for docs pre-authorised from the dashboard
 *   (`/ADD=` silent install); the 200 carries plaintext
 *   `{ accessToken, refreshToken, expiresIn: 3600, siteId }`. Interactive docs
 *   reject phrase polling so the phrase on the installer screen cannot redeem
 *   credentials.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    // no limiter runs before the body is read, so a malformed one is a 400, never a 500 for sentry
    const body = (await request.json().catch(() => null)) ?? {};
    const { deviceCode, pairPhrase } = body;

    if (!deviceCode && !pairPhrase) {
      return NextResponse.json(
        { error: 'Missing required field: deviceCode or pairPhrase' },
        { status: 400 }
      );
    }

    // Resolve the doc ref first (the deviceCode path is a query, not a get).
    // deviceCode → either flow; pairPhrase → only pre-authorised docs, enforced
    // inside the transaction below.
    let docRef;
    let adminDb: ReturnType<typeof getAdminDb>;
    const lookupMode: 'deviceCode' | 'pairPhrase' = pairPhrase ? 'pairPhrase' : 'deviceCode';
    let machineId: string | null = null;
    let version = 'unknown';

    const clientIp = getClientIp(request);
    const missKey = `device_code_poll_miss:${clientIp}`;
    let deviceCodeHash: string | null = null;
    if (lookupMode === 'deviceCode') {
      // the hash keys the rate limit, and a non-string would throw there: a 500 no limit counts
      if (typeof deviceCode !== 'string') {
        return NextResponse.json(
          { error: 'Invalid device code format' },
          { status: 400 }
        );
      }
      // a made-up code gets a fresh per-code budget, so codes that find nothing are capped per
      // ip, and read before the per-code limit so a flood past the cap spends no key per code
      const missBudget = await peekRateLimit(deviceCodePollMissRateLimit, missKey);
      if (!missBudget.success) {
        console.warn(`[agent/auth/device-code/poll] rate limited: ${missKey}`);
        return rateLimitedResponse(missBudget, 'endpoint-rate');
      }
      const crypto = await import('crypto');
      deviceCodeHash = crypto.createHash('sha256').update(deviceCode).digest('hex');
    }

    const rateLimitKey = deviceCodeHash
      ? `device_code_poll:${deviceCodeHash}`
      : `pair_phrase_poll:${clientIp}`;
    const rateResult = await checkRateLimit(
      deviceCodeHash ? deviceCodePollRateLimit : pairPhrasePollRateLimit,
      rateLimitKey,
    );
    if (!rateResult.success) {
      console.warn(`[agent/auth/device-code/poll] rate limited: ${rateLimitKey}`);
      return rateLimitedResponse(rateResult, 'endpoint-rate');
    }

    if (lookupMode === 'pairPhrase') {
      if (typeof pairPhrase !== 'string') {
        return NextResponse.json(
          { error: 'Invalid pairing phrase format' },
          { status: 400 }
        );
      }

      const normalized = normalizePairPhrase(pairPhrase);
      if (!normalized) {
        return NextResponse.json(
          { error: 'Invalid pairing phrase format' },
          { status: 400 }
        );
      }

      const machineIdResult = sanitizeMachineId(body.machineId);
      if (!machineIdResult.ok) {
        return NextResponse.json(
          { error: 'Invalid machineId' },
          { status: 400 }
        );
      }
      machineId = machineIdResult.machineId;
      version =
        typeof body.version === 'string' && body.version.trim()
          ? body.version.trim()
          : 'unknown';

      adminDb = getAdminDb();
      docRef = adminDb.collection('device_codes').doc(normalized);
      const snapshot = await docRef.get();
      if (!snapshot.exists) {
        return NextResponse.json(
          { error: 'Invalid pairing phrase' },
          { status: 404 }
        );
      }

      const snapshotData = snapshot.data?.();
      if (
        snapshotData?.status === 'authorized' &&
        snapshotData.deferTokenMint === true &&
        !machineId
      ) {
        return NextResponse.json(
          { error: 'machineId required for this pairing phrase' },
          { status: 400 }
        );
      }
    } else {
      adminDb = getAdminDb();
      const snapshot = await adminDb.collection('device_codes')
        .where('deviceCodeHash', '==', deviceCodeHash)
        .limit(1)
        .get();

      if (snapshot.empty) {
        await checkRateLimit(deviceCodePollMissRateLimit, missKey);
        return NextResponse.json(
          { error: 'Invalid device code' },
          { status: 404 }
        );
      }
      docRef = snapshot.docs[0].ref;
    }

    // Transactional read-and-delete so two concurrent polls can't both read
    // 'authorized' and both receive the tokens.
    const result = await adminDb.runTransaction(async (transaction) => {
      const doc = await transaction.get(docRef);

      if (!doc.exists) {
        return { error: 'Invalid device code', status: 404 } as const;
      }

      const data = doc.data()!;

      const expiresAt = data.expiresAt?.toMillis?.() || data.expiresAt?.getTime?.() || 0;
      if (Date.now() > expiresAt) {
        // Expired docs are not worth retaining.
        transaction.delete(docRef);
        return { error: 'expired', status: 410 } as const;
      }

      if (data.status === 'pending') {
        return { body: { status: 'pending' }, status: 202 } as const;
      }

      if (data.status === 'refused') {
        return { error: data.refusedReason as string, status: 402 } as const;
      }

      if (data.status === 'authorized') {
        const isV1 =
          data.wrapVersion === DEVICE_CODE_WRAP_VERSION &&
          typeof data.encryptedCredentials === 'string' &&
          data.encryptedCredentials.length > 0;
        const isLegacyPlaintext =
          Boolean(data.accessToken && data.refreshToken && data.preauthorized === true);

        // Phrase polling is only valid for pre-authorised docs: an interactive (v1)
        // doc requires the matching deviceCode, or the phrase alone could fetch the
        // ciphertext for offline attacks on the AES-GCM tag.
        if (lookupMode === 'pairPhrase' && isV1) {
          return {
            error:
              'this pairing phrase requires the matching device code (interactive pairing only)',
            status: 403,
          } as const;
        }
        // Same for legacy docs: phrase redemption only for the deferred-mint path
        // or deploy-window plaintext docs.
        if (
          lookupMode === 'pairPhrase' &&
          !isV1 &&
          data.deferTokenMint !== true &&
          !isLegacyPlaintext
        ) {
          return {
            error:
              'this pairing phrase requires the matching device code (interactive pairing only)',
            status: 403,
          } as const;
        }

        if (lookupMode === 'pairPhrase' && !isV1 && data.deferTokenMint === true) {
          if (!machineId) {
            return { error: 'machineId required for this pairing phrase', status: 400 } as const;
          }
          if (!data.siteId || !data.authorizedBy) {
            return { error: 'Invalid device code state', status: 400 } as const;
          }
          if (data.mintClaimExpiresAt && data.mintClaimExpiresAt > Date.now()) {
            return { body: { status: 'pending' }, status: 202 } as const;
          }

          const existingMachine = await machineOnSite(transaction, data.siteId, machineId);
          const replaceAnyMachine = data.replaceAnyMachine === true;
          if (
            existingMachine &&
            data.replaceMachineId !== machineId &&
            (!replaceAnyMachine || (await fleetSenderOnSite(transaction, data.siteId, machineId)))
          ) {
            return {
              error: `${machineId} is already on this site. to reinstall it, generate a code that names it.`,
              status: 409,
            } as const;
          }

          transaction.update(docRef, {
            mintMachineId: machineId,
            mintVersion: version,
            mintClaimExpiresAt: Date.now() + MINT_CLAIM_LEASE_MS,
          });
          return {
            claim: true,
            siteId: data.siteId as string,
            authorizedBy: data.authorizedBy as string,
            machineId: machineId as string,
            existingMachine,
            replaceAnyMachine,
          } as const;
        }

        if (isV1) {
          const siteId = data.siteId as string;
          const machineId = data.machineId as string;
          // the machine doc comes with the credentials, at handover rather than at
          // authorize: an authorize after the installer stopped polling must not
          // leave a doc that holds a plan slot.
          const existed = await stampPairing(transaction, siteId, machineId);
          // Single-use: delete the doc atomically with the read.
          transaction.delete(docRef);
          return {
            body: {
              wrapVersion: DEVICE_CODE_WRAP_VERSION,
              encryptedCredentials: data.encryptedCredentials as string,
              phrase: docRef.id,
            },
            status: 200,
            paired: { siteId, machineId, existed },
          } as const;
        }

        if (data.accessToken && data.refreshToken) {
          // deploy-window compat - remove next release
          transaction.delete(docRef);
          return {
            body: {
              accessToken: data.accessToken,
              refreshToken: data.refreshToken,
              expiresIn: 3600,
              siteId: data.siteId,
            },
            status: 200,
          } as const;
        }
      }

      return { error: 'Invalid device code state', status: 400 } as const;
    });

    if (result.claim) {
      const claimedMachineId = result.machineId;
      // the phrase is not consumed and the claim lease just lapses, so the same
      // phrase works once a machine is removed.
      const refusal = await machineLimitRefusal(result.siteId, claimedMachineId);
      if (refusal) {
        return NextResponse.json({ error: refusal }, { status: 402 });
      }

      const agentUid = `agent_${result.siteId}_${claimedMachineId}`.replace(/[^a-zA-Z0-9_]/g, '_');
      const claims = {
        role: 'agent',
        site_id: result.siteId,
        machine_id: claimedMachineId,
        version,
      };

      await ensureAgentAuthUser(getAdminAuth(), agentUid);
      const idToken = await mintAgentIdToken(agentUid, claims);

      const { refreshToken, refreshTokenHash } = newRefreshToken();
      const refreshTokenRef = adminDb.collection('agent_refresh_tokens').doc(refreshTokenHash);

      // null when the claim is gone, else whether the machine doc was there
      const existed = await adminDb.runTransaction(async (transaction): Promise<boolean | null> => {
        const doc = await transaction.get(docRef);
        if (!doc.exists) {
          return null;
        }

        const data = doc.data()!;
        const expiresAt = data.expiresAt?.toMillis?.() || data.expiresAt?.getTime?.() || 0;
        if (Date.now() > expiresAt) {
          transaction.delete(docRef);
          return null;
        }

        if (data.mintMachineId !== claimedMachineId || !(data.mintClaimExpiresAt > Date.now())) {
          return null;
        }

        const machineExisted = await stampPairing(transaction, result.siteId, claimedMachineId);
        transaction.delete(docRef);
        transaction.set(refreshTokenRef, {
          siteId: result.siteId,
          machineId: claimedMachineId,
          version,
          createdBy: result.authorizedBy,
          createdAt: FieldValue.serverTimestamp(),
          lastUsed: FieldValue.serverTimestamp(),
          agentUid,
        });
        return machineExisted;
      });

      if (existed === null) {
        return NextResponse.json({ error: 'Invalid pairing phrase' }, { status: 404 });
      }

      emitMutation({
        kind: 'site_mutated',
        siteId: result.siteId,
        actor: `user:${result.authorizedBy}`,
        targetId: claimedMachineId,
        attributes: {
          verb: 'machine.pair',
          endpoint: '/api/agent/auth/device-code/poll',
          method: 'POST',
          siteId: result.siteId,
          machineId: claimedMachineId,
          deferredTokenMint: true,
          existingMachine: result.existingMachine,
          replaceAnyMachine: result.replaceAnyMachine,
        },
      });

      await recordPairing(result.siteId, claimedMachineId, existed);

      return applyRateLimitCounters(
        NextResponse.json(
          {
            accessToken: idToken,
            refreshToken,
            expiresIn: 3600,
            siteId: result.siteId,
          },
          { status: 200 }
        ),
        rateResult,
      );
    }

    if ('error' in result) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status }
      );
    }

    if (result.paired) {
      await recordPairing(result.paired.siteId, result.paired.machineId, result.paired.existed);
    }

    return applyRateLimitCounters(NextResponse.json(result.body, { status: result.status }), rateResult);
  } catch (error: unknown) {
    return apiError(error, 'agent/auth/device-code/poll');
  }
}
