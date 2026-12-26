import { IdentityError } from '@mosetta/identity';
import type { IExecutionTarget, IRequestExecution, TRequestExecution } from '@mosetta/server/factoryGate';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { BLOCK_ORIGIN_HEADER, HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import { evaluateCapabilities, resolveActionDatabaseGrant } from './actionCapabilities';
import { gateKeeper, withIdentity } from './gateKeeper';
import { runUnmeasured } from './hostActionTelemetry';
import type { HostActionTrace, TActionMeasure } from './hostActionTelemetry';
import type { IHostConfig } from './hostConfigTypes';
import { boundedHostConfig, visitorBounds, withActionSite } from './hostHeaders';
import { readablePreview } from './hostPreviewDoors';
import { limitActionGrants } from './projectCapabilityAdmission';
import { proxyAnonymousRemoteAction } from './remoteActionProxy';

async function gateActionRequest(selected: Request, config: IHostConfig): Promise<Request | Response> {
  if (!new URL(selected.url).pathname.startsWith('/api/server-action/')) return selected;
  const verdict = await gateKeeper(selected, config);
  if (verdict.response) return verdict.response;
  return verdict.visitor ? visitorBounds(selected, config) : selected;
}

async function resolveDraftAccess(selected: Request, identified: Request, config: IHostConfig): Promise<boolean> {
  if (await config.preview?.held()) return true;
  const carried = HostContextCodec.parseCaller(identified.headers.get(IDENTITY_HEADER));
  const blockOrigin = selected.headers.get(BLOCK_ORIGIN_HEADER);
  const preview = blockOrigin ? new URLSearchParams(blockOrigin).get('preview') : null;
  if (typeof carried?.id !== 'string' || !preview) return false;
  return readablePreview(await boundedHostConfig(config), preview);
}

async function specialActionExecution(config: IHostConfig, request: Request, target: IExecutionTarget): Promise<IRequestExecution | Response | null | undefined> {
  return (await config.personalExecution?.(request, target)) ?? (await config.platformExecution?.(request, target));
}

async function admitIdentity(
  ...[request, config, measure]: [Request, IHostConfig, TActionMeasure]
): Promise<Request> {
  const identity = config.identity;
  return identity ? measure('admission.identity', () => identity.inward(request)) : withIdentity(request, null);
}

function actionAdmissionError(error: unknown): Response {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: { 'cache-control': 'no-store' } });
}

async function admitServerCachedAction(
  selected: Request,
  target: IExecutionTarget,
  options: {
    readonly config: IHostConfig;
    readonly ctx?: IHostContext;
    readonly measure: TActionMeasure;
    readonly admission: Awaited<ReturnType<NonNullable<IHostConfig['actionCapabilityAdmission']>>> | undefined;
  },
): Promise<IRequestExecution | Response> {
  const { config, ctx, measure, admission } = options;
  const gated = await measure('admission.gate', () => gateActionRequest(selected, config));
  if (gated instanceof Response) return gated;
  const anonymous = withActionSite(withIdentity(gated, null), false, config.siteCode);
  const resolved = admission instanceof Response ? undefined : admission;
  const evaluation = resolved?.evaluation ?? await evaluateCapabilities(target, undefined);
  const database = config.databaseGrant
    ? await resolveActionDatabaseGrant({ target, evaluation: { ...evaluation, databaseMode: evaluation.databaseMode === 'none' ? 'none' : 'read' }, projectId: config.projectId, databaseGrant: config.databaseGrant, ctx })
    : undefined;
  return limitActionGrants({ request: anonymous, callerOutbound: null, ...(database !== undefined ? { database } : {}) }, resolved);
}

async function admitStandardAction(
  selected: Request,
  target: IExecutionTarget,
  options: {
    readonly config: IHostConfig;
    readonly ctx?: IHostContext;
    readonly trace: ReturnType<HostActionTrace['forTarget']> | undefined;
    readonly measure: TActionMeasure;
    readonly admission: Awaited<ReturnType<NonNullable<IHostConfig['actionCapabilityAdmission']>>> | undefined;
  },
): Promise<IRequestExecution | Response> {
  const { config, ctx, trace, measure, admission } = options;
  const resolvedAdmission = admission instanceof Response ? undefined : admission;
  const special = await measure('admission.special', () => specialActionExecution(config, selected, target));
  if (special) {
    if (!(special instanceof Response)) trace?.admit(special.request);
    return limitActionGrants(special, resolvedAdmission);
  }
  const gated = await measure('admission.gate', () => gateActionRequest(selected, config));
  if (gated instanceof Response) return gated;
  const identified = await admitIdentity(gated, config, measure);
  trace?.admit(identified);
  const draftAccess = await measure('admission.preview', () => resolveDraftAccess(gated, identified, config));
  const inward = withActionSite(identified, draftAccess, config.siteCode);
  const granted = await config.execution?.(inward, target, measure, resolvedAdmission?.evaluation) ?? { request: inward };
  if (granted instanceof Response) return granted;
  if (granted.database === undefined && config.databaseGrant) {
    const evaluation = resolvedAdmission?.evaluation ?? await evaluateCapabilities(target, undefined);
    const database = await resolveActionDatabaseGrant({ target, evaluation, projectId: config.projectId, databaseGrant: config.databaseGrant, ctx });
    return limitActionGrants({ ...granted, database }, resolvedAdmission);
  }
  return limitActionGrants(granted, resolvedAdmission);
}

export function createHostExecution(config: IHostConfig, actionTrace?: HostActionTrace, ctx?: IHostContext): TRequestExecution {
  return async (selected, target) => {
    const trace = actionTrace?.forTarget(target);
    const measure = trace?.measure ?? runUnmeasured;
    try {
      const admission = await config.actionCapabilityAdmission?.(target);
      if (admission instanceof Response) return admission;
      if (target.remote === true) {
        return await proxyAnonymousRemoteAction({ request: selected, target, config });
      }
      if (target.cache?.server) {
        return await admitServerCachedAction(selected, target, { config, ctx, measure, admission });
      }
      return await admitStandardAction(selected, target, { config, ctx, trace, measure, admission });
    } catch (error) {
      // safe: action execution boundary returns sanitized identity failure JSON
      return actionAdmissionError(error);
    }
  };
}
