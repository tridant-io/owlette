/**
 * PATCH /api/sites/{siteId}/machines/{machineId}/hoot-enabled — body `{ enabled: boolean }`.
 *
 * Toggles the per-machine `cortexEnabled` flag. When false, hoot tool calls (manual chat
 * and autonomous investigations) are blocked at the dispatch layer for that machine; the
 * agent stays online for monitoring.
 *
 * security-boundary-migration wave 3.2: capability `MACHINE_CONFIG_WRITE`, api-key scope
 * `machine=<id>:write`.
 */
import { NextResponse } from 'next/server';
import { problemFromError } from '@/lib/apiErrors';
import { withRateLimit } from '@/lib/withRateLimit';
import { resolveAuth } from '@/lib/apiAuth.server';
import { authorizedSiteHandler } from '@/lib/authorizedHandler.server';
import { setHootEnabled } from '@/lib/actions/setHootEnabled.server';
import { ActionInputError } from '@/lib/actions/createProcess.server';

const patchWrapped = authorizedSiteHandler<{ siteId: string; machineId: string }>({
  capability: 'MACHINE_CONFIG_WRITE',
  siteIdParam: 'path',
  targetKind: 'machine',
  targetIdParam: 'machineId',
  apiKeyScope: { resource: 'machine', idParam: 'machineId', permission: 'write' },
})(async (request, ctx, routeContext) => {
  try {
    const { machineId } = await routeContext.params;

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return problem(400, 'invalid_body', 'Request body must be valid JSON.');
    }

    if (typeof body.enabled !== 'boolean') {
      return problem(400, 'invalid_enabled', 'Field `enabled` must be a boolean.');
    }

    const auth = await resolveAuth(request);
    const auditActor = auth.keyContext
      ? `apiKey:${auth.keyContext.keyId}`
      : `user:${auth.userId}`;

    try {
      const result = await setHootEnabled(
        { siteId: ctx.siteId, actor: ctx.actor, auditActor },
        { machineId, enabled: body.enabled },
      );
      return NextResponse.json({ ok: true, data: result });
    } catch (e) {
      if (e instanceof ActionInputError) {
        return problem(e.status, e.code, e.message);
      }
      throw e;
    }
  } catch (error: unknown) {
    return problemFromError(error, 'sites/[siteId]/machines/[machineId]/hoot-enabled:PATCH');
  }
});

export const PATCH = withRateLimit(patchWrapped, {
  strategy: 'api',
  identifier: 'ip',
});

function problem(status: number, code: string, detail: string): NextResponse {
  return NextResponse.json(
    { type: 'about:blank', title: code, status, code, detail },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}
