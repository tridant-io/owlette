/**
 * Wraps a Next.js route handler with IP- or user-based rate limiting.
 *
 * ```ts
 * export const POST = withRateLimit(handler, {
 *   strategy: 'auth',  // 'tokenExchange' | 'tokenRefresh' | 'pairingMint' | 'pairingAuthorize' | 'user'
 *   identifier: 'ip',  // 'user' for authenticated endpoints
 * });
 * ```
 *
 * a paired machine's own routes take `{ strategy: 'agent', identifier: 'machine' }`: keyed on
 * the machine its agent token names, or per ip while the token does not verify.
 */

import type { NextRequest, NextResponse } from 'next/server';
import {
  authRateLimit,
  forgotPasswordRateLimit,
  signupRateLimit,
  tokenExchangeRateLimit,
  tokenRefreshRateLimit,
  pairingMintRateLimit,
  pairingAuthorizeRateLimit,
  userRateLimit,
  agentAlertRateLimit,
  uploadRateLimit,
  apiRateLimit,
  agentApiRateLimit,
  getClientIp,
  checkRateLimit,
  peekRateLimit,
  getRateLimitHeaders,
  type RateLimitedReason,
  type RateLimiter,
} from './rateLimit';
import { problem, ProblemType } from './apiErrors';

type RateLimitStrategy =
  | 'auth'
  | 'forgotPassword'
  | 'signup'
  | 'tokenExchange'
  | 'tokenRefresh'
  | 'pairingMint'
  | 'pairingAuthorize'
  | 'user'
  | 'agentAlert'
  | 'upload'
  | 'api'
  | 'agent';
type IdentifierType = 'ip' | 'user' | 'machine';

const LIMITERS: Record<RateLimitStrategy, RateLimiter> = {
  auth: authRateLimit,
  forgotPassword: forgotPasswordRateLimit,
  signup: signupRateLimit,
  tokenExchange: tokenExchangeRateLimit,
  tokenRefresh: tokenRefreshRateLimit,
  pairingMint: pairingMintRateLimit,
  pairingAuthorize: pairingAuthorizeRateLimit,
  user: userRateLimit,
  agentAlert: agentAlertRateLimit,
  upload: uploadRateLimit,
  api: apiRateLimit,
  agent: agentApiRateLimit,
};

interface RateLimitOptions {
  strategy: RateLimitStrategy;
  identifier: IdentifierType;
  getUserId?: (request: NextRequest) => Promise<string | null>;
  /** Override the derived reason used in the Roost-Rate-Limited-Reason header. */
  reason?: RateLimitedReason;
}

function reasonFor(strategy: RateLimitStrategy, identifier: IdentifierType): RateLimitedReason {
  if (strategy === 'user' || strategy === 'api') {
    return identifier === 'user' ? 'key-rate' : 'endpoint-rate';
  }
  if (
    strategy === 'auth' ||
    strategy === 'forgotPassword' ||
    strategy === 'signup' ||
    strategy === 'tokenExchange' ||
    strategy === 'tokenRefresh' ||
    strategy === 'pairingMint' ||
    strategy === 'pairingAuthorize'
  ) {
    return 'endpoint-rate';
  }
  if (strategy === 'upload' || strategy === 'agentAlert' || strategy === 'agent') {
    return 'endpoint-rate';
  }
  return 'global-rate';
}

function requestHasApiKeyCredential(request: NextRequest): boolean {
  if (request.headers.get('x-api-key')?.startsWith('owk_')) return true;

  const auth = request.headers.get('authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return Boolean(match?.[1]?.startsWith('owk_'));
}

async function getApiKeyRateLimitIdentifier(request: NextRequest): Promise<string | null> {
  if (!requestHasApiKeyCredential(request)) return null;

  try {
    const { resolveApiKeyRateLimitIdentity } = await import('@/lib/apiAuth.server');
    return await resolveApiKeyRateLimitIdentity(request);
  } catch {
    return null;
  }
}

/**
 * The 429 a rate-limited request gets, for the wrapper and for routes that
 * check a limiter inside their handler (after auth has resolved the key).
 * `code` replaces `rate_limited` for a limiter clients branch on by name.
 */
export function rateLimitedResponse(
  result: Awaited<ReturnType<typeof checkRateLimit>>,
  reason: RateLimitedReason,
  code?: string,
): NextResponse {
  const headers = getRateLimitHeaders({ ...result, reason });

  const retryAfter = result.retryAfter ?? 1;
  const message = `Too many requests. Please try again in ${retryAfter} seconds.`;

  return problem(
    {
      type: ProblemType.RateLimited,
      title: 'rate limited',
      status: 429,
      detail: message,
      retryAfter,
      error: 'Rate limit exceeded',
      message,
      code,
    },
    headers,
  );
}

/** The counters a request under the limit carries on its own response. */
export function applyRateLimitCounters(
  response: NextResponse,
  result: Awaited<ReturnType<typeof checkRateLimit>>,
): NextResponse {
  // Counters only on success — no Retry-After or reason on 200s.
  const headers = getRateLimitHeaders({
    limit: result.limit,
    remaining: result.remaining,
    reset: result.reset,
  });
  Object.entries(headers).forEach(([key, value]) => {
    response.headers.set(key, value);
  });
  return response;
}

/**
 * Generic over the extra args Next.js passes the route (e.g. the App-Router
 * `context` with dynamic params); they are forwarded to the handler unchanged.
 */
export function withRateLimit<TArgs extends unknown[]>(
  handler: (request: NextRequest, ...rest: TArgs) => Promise<NextResponse>,
  options: RateLimitOptions
) {
  return async (request: NextRequest, ...rest: TArgs): Promise<NextResponse> => {
    let ratelimiter = LIMITERS[options.strategy];

    let identifier: string;
    let usedApiKeyIdentifier = false;

    if (options.identifier === 'machine') {
      // read before the token is checked, so a spent budget stops the checking too
      const unverifiedKey = `agent_api_unauthorized:${getClientIp(request)}`;
      const unverified = await peekRateLimit(apiRateLimit, unverifiedKey);
      if (!unverified.success) {
        console.warn(`[RateLimit] Rate limit exceeded for ${options.strategy}:`, unverifiedKey);
        return rateLimitedResponse(unverified, options.reason ?? reasonFor(options.strategy, options.identifier));
      }
      const { agentClaims } = await import('@/lib/agentAuth.server');
      const agent = await agentClaims(request);
      if (agent) {
        identifier = `agent_api:${agent.siteId}:${agent.machineId}`;
      } else {
        ratelimiter = apiRateLimit;
        identifier = unverifiedKey;
      }
    } else if (options.identifier === 'ip') {
      const apiKeyIdentifier = options.strategy === 'api'
        ? await getApiKeyRateLimitIdentifier(request)
        : null;
      usedApiKeyIdentifier = !!apiKeyIdentifier;
      identifier = apiKeyIdentifier || getClientIp(request);
    } else if (options.identifier === 'user') {
      if (!options.getUserId) {
        console.error('[RateLimit] getUserId function required for user-based rate limiting');
        identifier = getClientIp(request); // Fallback to IP
      } else {
        const userId = await options.getUserId(request);
        identifier = userId || getClientIp(request); // Fallback to IP if no user
      }
    } else {
      identifier = getClientIp(request);
    }

    const result = await checkRateLimit(ratelimiter, identifier);
    const reason = options.reason ?? (usedApiKeyIdentifier ? 'key-rate' : reasonFor(options.strategy, options.identifier));

    if (!result.success) {
      console.warn(`[RateLimit] Rate limit exceeded for ${options.strategy}:`, identifier);
      return rateLimitedResponse(result, reason);
    }

    return applyRateLimitCounters(await handler(request, ...rest), result);
  };
}

/** getUserId implementation for user-based rate limiting. */
export async function getUserIdFromSession(request: NextRequest): Promise<string | null> {
  try {
    const { getSessionFromRequest } = await import('@/lib/sessionManager.server');
    const session = await getSessionFromRequest(request);
    return session.userId || null;
  } catch {
    // Fall back to IP-based limiting.
    return null;
  }
}
