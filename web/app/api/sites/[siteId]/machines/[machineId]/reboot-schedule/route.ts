/**
 * PUT /api/sites/{siteId}/machines/{machineId}/reboot-schedule — writes the
 * schedule to the machine's config doc; the agent's config listener mirrors it
 * into local `config.json`, where the reboot state machine reads it.
 *
 * Capability `MACHINE_CONFIG_WRITE`, api-key scope `machine=<id>:write`.
 * Body: `{ schedule: { enabled, entries: [{ id, days: ["mon",…], time: "03:00" }] } }`.
 */
import { NextResponse } from 'next/server';
import { problemFromError } from '@/lib/apiErrors';
import { withRateLimit } from '@/lib/withRateLimit';
import { resolveAuth } from '@/lib/apiAuth.server';
import { authorizedSiteHandler } from '@/lib/authorizedHandler.server';
import {
  setRestartSchedule,
  type RestartScheduleInput,
} from '@/lib/actions/setRestartSchedule.server';
import { ActionInputError } from '@/lib/actions/createProcess.server';

const putWrapped = authorizedSiteHandler<{ siteId: string; machineId: string }>({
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

    if (!body.schedule || typeof body.schedule !== 'object') {
      return problem(400, 'missing_schedule', 'Field `schedule` is required.');
    }

    const auth = await resolveAuth(request);
    const auditActor = auth.keyContext
      ? `apiKey:${auth.keyContext.keyId}`
      : `user:${auth.userId}`;

    try {
      const result = await setRestartSchedule(
        { siteId: ctx.siteId, actor: ctx.actor, auditActor },
        {
          machineId,
          schedule: body.schedule as RestartScheduleInput,
        },
      );
      return NextResponse.json({ ok: true, data: result });
    } catch (e) {
      if (e instanceof ActionInputError) {
        return problem(e.status, e.code, e.message);
      }
      throw e;
    }
  } catch (error: unknown) {
    return problemFromError(error, 'sites/[siteId]/machines/[machineId]/reboot-schedule:PUT');
  }
});

export const PUT = withRateLimit(putWrapped, {
  strategy: 'api',
  identifier: 'ip',
});

function problem(status: number, code: string, detail: string): NextResponse {
  return NextResponse.json(
    { type: 'about:blank', title: code, status, code, detail },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );
}
