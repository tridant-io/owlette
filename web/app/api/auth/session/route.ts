/**
 * Session management API — HTTPOnly cookie sessions.
 * POST create (after Firebase auth) · DELETE sign out · GET status.
 * Rate limited to 120 requests/min per IP.
 *
 * MFA (Wave 2): POST bakes `mfaRequired` / `mfaVerified` into the cookie from
 * `users/{uid}.mfaEnrolled`; GET exposes them as UX hints only — the proxy is the gate.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  createSession,
  destroySession,
  getSessionData,
} from '@/lib/sessionManager.server';
import { withRateLimit } from '@/lib/withRateLimit';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import { apiError } from '@/lib/apiErrorResponse';
import { appLinkMfaFromIdToken, type AppLinkMfa } from '@/lib/appLink.server';
import { MAX_SESSION_LIFETIME_DAYS, SESSION_LIFETIME_DAYS } from '@/lib/sessionCutoff.server';
import { recordAuthFailure, recordSignIn } from '@/lib/authEvents.server';
import { ApiAuthError, requirePreMfaSession } from '@/lib/apiAuth.server';

/**
 * POST /api/auth/session — create a session after successful Firebase auth.
 * Body: `{ idToken, userId? (must match idToken), durationDays? }`. 10 req/min per IP.
 */
export const POST = withRateLimit(async (request: NextRequest) => {
  try {
    const body = await request.json();
    const { userId, durationDays = SESSION_LIFETIME_DAYS, idToken } = body;

    if (!idToken || typeof idToken !== 'string') {
      return NextResponse.json(
        { error: 'Missing or invalid ID token' },
        { status: 400 }
      );
    }

    let verifiedUserId: string;
    let appLinkMfa: AppLinkMfa | undefined;
    let authTime: number;
    let signInProvider: string | undefined;
    try {
      const adminAuth = getAdminAuth();
      // checkRevoked: a token signed in before a password reset must not mint a cookie that
      // postdates the reset, which would pass the session cutoff.
      const decoded = await adminAuth.verifyIdToken(idToken, true);
      verifiedUserId = decoded.uid;
      appLinkMfa = appLinkMfaFromIdToken(decoded);
      authTime = decoded.auth_time;
      signInProvider = decoded.firebase?.sign_in_provider;
    } catch {
      return NextResponse.json(
        { error: 'Invalid or expired ID token' },
        { status: 401 }
      );
    }

    // Optional userId must match verified token
    if (userId && userId !== verifiedUserId) {
      recordAuthFailure(request, {
        userId: verifiedUserId,
        capability: 'AUTH_SIGN_IN',
        event: 'sign_in_failed',
        reason: 'user_id_mismatch',
      });
      return NextResponse.json(
        { error: 'User ID does not match token' },
        { status: 403 }
      );
    }

    if (durationDays && (typeof durationDays !== 'number' || durationDays < 1 || durationDays > MAX_SESSION_LIFETIME_DAYS)) {
      return NextResponse.json(
        { error: `Invalid duration (must be 1-${MAX_SESSION_LIFETIME_DAYS} days)` },
        { status: 400 }
      );
    }

    const userDoc = await getAdminDb().collection('users').doc(verifiedUserId).get();
    const role = userDoc.data()?.role ?? 'member';
    if (userDoc.exists && typeof userDoc.data()?.deletedAt === 'number') {
      recordAuthFailure(request, {
        userId: verifiedUserId,
        capability: 'AUTH_SIGN_IN',
        event: 'sign_in_failed',
        reason: 'user_deleted',
        role,
      });
      return NextResponse.json(
        { error: 'User is deleted or inactive' },
        { status: 403 }
      );
    }

    // Session creation reads users/{uid}.mfaEnrolled and bakes mfaRequired/mfaVerified into
    // the cookie; the proxy enforces the gate, so the POST response needn't surface them.
    // An app-link sign-in inherits the approving browser session's MFA state, and the time and
    // network of its ceremony rather than this sign-in's.
    await createSession(
      verifiedUserId,
      durationDays,
      appLinkMfa?.satisfiedBy,
      appLinkMfa?.completedAt,
      appLinkMfa?.network,
    );

    recordSignIn(request, {
      userId: verifiedUserId,
      role,
      method: appLinkMfa ? 'app_link' : signInProvider === 'custom' ? 'passkey' : signInProvider ?? 'unknown',
      authTime,
    });

    return NextResponse.json({
      success: true,
      message: 'Session created',
      expiresIn: durationDays * 24 * 60 * 60, // seconds
    });
  } catch (error) {
    return apiError(error, 'auth/session POST');
  }
}, {
  strategy: 'auth',
  identifier: 'ip',
});

/** DELETE /api/auth/session — destroy the current session (sign out). */
export async function DELETE() {
  try {
    await destroySession();

    return NextResponse.json({
      success: true,
      message: 'Session destroyed',
    });
  } catch (error) {
    return apiError(error, 'auth/session DELETE');
  }
}

/**
 * GET /api/auth/session — session status.
 * `{ authenticated, userId, expiresAt, mfaRequired, mfaVerified, mfaCompletedAt }`; the
 * mfa* fields are null for pre-Wave-2 sessions and are UX hints only — the proxy is the
 * authoritative MFA gate, not this response. A cookie the API refuses (signed out, or
 * minted before the account's cutoff) reads as no session.
 */
export async function GET(request: NextRequest) {
  const noSession = {
    authenticated: false,
    userId: null,
    expiresAt: null,
    mfaRequired: null,
    mfaVerified: null,
    mfaCompletedAt: null,
  };
  try {
    try {
      await requirePreMfaSession(request);
    } catch (error) {
      if (error instanceof ApiAuthError) return NextResponse.json(noSession);
      throw error;
    }
    const sessionData = await getSessionData();

    if (!sessionData) {
      return NextResponse.json(noSession);
    }

    return NextResponse.json({
      authenticated: true,
      userId: sessionData.userId,
      expiresAt: sessionData.expiresAt,
      expiresIn: Math.max(0, Math.floor((sessionData.expiresAt - Date.now()) / 1000)), // seconds
      mfaRequired:
        typeof sessionData.mfaRequired === 'boolean'
          ? sessionData.mfaRequired
          : null,
      mfaVerified:
        typeof sessionData.mfaVerified === 'boolean'
          ? sessionData.mfaVerified
          : null,
      mfaCompletedAt: sessionData.mfaCompletedAt ?? null,
    });
  } catch (error) {
    return apiError(error, 'auth/session GET');
  }
}
