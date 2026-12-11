// THE HOST: what serves ONE project once the request reached it — on the platform's
// Workers, on a Worker of its own, or on workerd on a server of its own. Nothing of the platform's
// is here — no registry, cabinet, GitHub, interview or assistant: the platform plugs its routes in.
import { IdentityError } from '@mosetta/identity';
import { ProjectAccess } from '@mosetta/server-action/access';
import { BLOCK_ORIGIN_HEADER, HostContextCodec, IDENTITY_HEADER } from '@mosetta/server-action/core';
import type { FactoryGate, TRequestExecution } from '@mosetta/server/factoryGate';
import { ServerTiming, withServerTiming } from '@mosetta/server/serverTiming';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { hostGrantThrough } from '../bridges/hostResourceStore';
import { crossOrigin, gateKeeper, holdsPreview, isEditingSurface, stripHostRouting, tradeViewLink, withIdentity } from './gateKeeper';
import { hostMediaPath, INSTALLATIONS_PATH } from './hostConfigTypes';
import type { IHostConfig } from './hostConfigTypes';
import {
  bootstrapDefaultServices,
  hostCapabilitiesOf,
  hostNeedsEditors,
  PROJECT_PATH,
  tryCommandDoor,
  tryHostEditorDoor,
} from './hostDoors';
import type { IHostExtension } from './hostDoors';
import {
  boundedHostConfig,
  edgeCache,
  editorsOnly,
  editorsOrGranted,
  jsonError,
  VISITOR_BODY_MAX,
  visitorBounds,
  withDisabledDistributions,
  withDraftAccess,
  withPublicOrigin,
  withSite,
} from './hostHeaders';
import { previewNoticePage, readablePreview } from './hostPreviewDoors';
import type { TKeepAlive } from './hostPreviewDoors';
import { secretsThrough } from './hostSecrets';
import { finishRunnerResponse, runUnmeasured, startHostActionTrace } from './hostActionTelemetry';
import type { HostActionTrace } from './hostActionTelemetry';
import { isExternalServerAction, startHostRequestTrace } from './hostTelemetry';
import { asLooked, lookOf, withLook } from './previewOverride';
import { withDefaultIcon } from './siteIcon';

export {
  boundedHostConfig,
  edgeCache,
  editorsOnly,
  editorsOrGranted,
  hostCapabilitiesOf,
  hostNeedsEditors,
  jsonError,
  PROJECT_PATH,
  VISITOR_BODY_MAX,
  withDisabledDistributions,
  withDraftAccess,
  withPublicOrigin,
  withSite,
};
export type { IHostExtension };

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

function createHostExecution(config: IHostConfig, actionTrace?: HostActionTrace): TRequestExecution {
  return async (selected, target) => {
    const trace = actionTrace?.forTarget(target);
    const measure = trace?.measure ?? runUnmeasured;
    try {
      const special = await measure('admission.special', async () => (
        (await config.personalExecution?.(selected, target)) ?? (await config.platformExecution?.(selected, target))
      ));
      if (special) {
        if (!(special instanceof Response)) trace?.admit(special.request);
        return special;
      }
      const gated = await measure('admission.gate', () => gateActionRequest(selected, config));
      if (gated instanceof Response) return gated;
      const identity = config.identity;
      const identified = identity ? await measure('admission.identity', () => identity.inward(gated)) : withIdentity(gated, null);
      trace?.admit(identified);
      const draftAccess = await measure('admission.preview', () => resolveDraftAccess(gated, identified, config));
      const inward = withSite(withDraftAccess(identified, draftAccess), config.siteCode);
      return config.execution ? await config.execution(inward, target, trace?.measure) : { request: inward };
    } catch (error) {
      // safe: action execution boundary returns sanitized identity failure JSON
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: { 'cache-control': 'no-store' } });
    }
  };
}

function isServiceCallPath(pathname: string): boolean {
  return hostNeedsEditors(pathname) || pathname === INSTALLATIONS_PATH
    || pathname.startsWith(INSTALLATIONS_PATH + '/') || pathname.startsWith('/api/server-action/');
}

function handleHostMedia(request: Request, config: IHostConfig, keepAlive: TKeepAlive): Promise<Response> {
  const mutates = request.method !== 'GET' && request.method !== 'HEAD';
  if (mutates && crossOrigin(request)) return Promise.resolve(jsonError(403, 'CROSS_ORIGIN'));
  if (!config.mediaFetch) return Promise.resolve(jsonError(503, 'MEDIA_AUTHORITY_UNAVAILABLE'));
  return mutates ? keepAlive(config.mediaFetch(request)) : config.mediaFetch(request);
}

interface IServeHostContext<C extends IHostConfig> {
  readonly request: Request;
  readonly config: C;
  readonly runner: FactoryGate;
  readonly ctx: IHostContext | undefined;
  readonly extension: IHostExtension<C> | null;
}

interface IPreGateResult<C extends IHostConfig> {
  readonly response?: Response;
  readonly request: Request;
  readonly config: C;
}

async function resolvePreGateDoors<C extends IHostConfig>(
  input: IServeHostContext<C>,
  options: {
    readonly keepAlive: TKeepAlive;
    readonly run: (inward: Request, executionOverride?: TRequestExecution) => Promise<Response>;
    readonly again: (inner: Request, config: C) => Promise<Response>;
  },
): Promise<IPreGateResult<C>> {
  let { request, config } = input;
  const { pathname } = new URL(request.url);
  const commandReply = tryCommandDoor(pathname, request, { config, keepAlive: options.keepAlive });
  if (commandReply) return { response: await commandReply, request, config };
  if (config.serviceCall && isServiceCallPath(pathname)) {
    const served = await config.serviceCall(request, options.run);
    if (served) return { response: served, request, config };
  }
  if (hostMediaPath(pathname)) {
    return { response: await handleHostMedia(request, config, options.keepAlive), request, config };
  }
  if (hostNeedsEditors(pathname) || input.extension?.needsEditors(pathname)) config = await boundedHostConfig(config);
  request = ProjectAccess.withContext(request, { projectId: config.projectId ?? 'site', scopeIds: config.scopeIds ?? ['common'] });
  const doorReply = tryHostEditorDoor(pathname, request, { config, extension: input.extension, keepAlive: options.keepAlive });
  if (doorReply) return { response: await doorReply, request, config };
  if (input.extension) {
    const answered = await input.extension.serve(request, config, input.ctx, (inner) => options.again(inner, config));
    if (answered) return { response: answered, request, config };
  }
  return { request, config };
}

async function checkPreviewGate(request: Request, url: URL, config: IHostConfig): Promise<{ readonly previewToken: string | null; readonly response?: Response }> {
  const traded = await tradeViewLink(request, config);
  if (traded) return { previewToken: null, response: traded };
  const previewToken = request.method === 'GET' || request.method === 'HEAD' ? url.searchParams.get('previewToken') : null;
  if (previewToken !== null && (!(await holdsPreview(request, previewToken, config.sessionSecret, undefined, config.projectId ?? url.hostname)) || !await config.preview?.held())) {
    return { previewToken, response: previewNoticePage(403, '<p>This preview opens by its link.</p><p>Ask whoever sent it for the whole link.</p>') };
  }
  return { previewToken };
}

async function admitThroughGate(
  request: Request,
  config: IHostConfig,
  options: {
    readonly run: (inward: Request, executionOverride?: TRequestExecution) => Promise<Response>;
    readonly traceSession: Awaited<ReturnType<typeof startHostRequestTrace>>;
    readonly waitUntil?: (work: Promise<unknown>) => void;
  },
): Promise<Request | Response> {
  const { run, traceSession, waitUntil } = options;
  const gate = await gateKeeper(request, config, { routedAction: true });
  if (gate.response) {
    traceSession.trace?.step('request.blocked', 'gate', { statusCode: gate.response.status, level: gate.response.status >= 500 ? 'error' : 'warn' });
    traceSession.finish(gate.response.status);
    return gate.response;
  }
  if (gate.visitor) {
    const bounded = await visitorBounds(request, config);
    if (bounded instanceof Response) {
      traceSession.trace?.step('request.rate_limited', 'gate', { statusCode: bounded.status, level: 'warn' });
      traceSession.finish(bounded.status);
      return bounded;
    }
    traceSession.trace?.step('request.passed', 'gate');
    return bounded;
  }
  if (waitUntil) waitUntil(bootstrapDefaultServices(request, config, run));
  else await bootstrapDefaultServices(request, config, run);
  traceSession.trace?.step('request.passed', 'gate');
  return request;
}

function prepareRunnerInward(
  admitted: Request,
  config: IHostConfig,
  options: { readonly hasPreview: boolean; readonly lookKey: string | null },
): Request {
  const identified = ProjectAccess.withContext(withIdentity(admitted, null), {
    projectId: config.projectId ?? 'site',
    scopeIds: config.scopeIds ?? ['common'],
  });
  return withDefaultIcon(withLook(withDraftAccess(withDisabledDistributions(
    withPublicOrigin(identified, config.publicOrigin),
    config.disabledDistributions ?? [],
  ), options.hasPreview), options.lookKey));
}

async function serveThroughRunner(
  input: {
    readonly request: Request;
    readonly url: URL;
    readonly config: IHostConfig;
    readonly runner: FactoryGate;
    readonly ctx: IHostContext | undefined;
    readonly execution: TRequestExecution;
    readonly run: (inward: Request, executionOverride?: TRequestExecution) => Promise<Response>;
    readonly waitUntil?: (work: Promise<unknown>) => void;
    readonly keepAlive: TKeepAlive;
    readonly previewToken: string | null;
  },
): Promise<Response> {
  const { request, url, config, runner, ctx, execution, run, waitUntil, keepAlive, previewToken } = input;
  const actionTrace = startHostActionTrace(request, config);
  const isExternalAction = isExternalServerAction(url.pathname);
  const traceSession = await startHostRequestTrace(request, config, {
    enabled: (isExternalAction || !isEditingSurface(url, config)) && !url.pathname.startsWith('/__mosetta__/'),
    isAction: isExternalAction,
    waitUntil,
  });
  const timing = new ServerTiming();
  const admitted = await timing.measure('gate', () => admitThroughGate(request, config, { run, traceSession, waitUntil }));
  if (admitted instanceof Response) return withServerTiming(admitted, timing);

  const knownPalettes = new Set(config.providers.flatMap((p) => (p.source ? [p.source] : [])));
  const look = await lookOf(request, config.sessionSecret, undefined, knownPalettes, config.projectId ?? url.hostname);
  if (look.response) {
    traceSession.finish(look.response.status);
    return look.response;
  }
  const heldPreview = await config.preview?.held() ?? undefined;
  const inward = prepareRunnerInward(admitted, config, { hasPreview: Boolean(heldPreview), lookKey: look.key });
  const dbGrant = config.projectId ? config.databaseGrant?.(config.projectId, ctx) : undefined;
  const actionExecution = actionTrace ? createHostExecution(config, actionTrace) : execution;
  const runWork = runner.fetch(inward, undefined, hostGrantThrough(ctx, undefined, heldPreview), waitUntil,
    secretsThrough(ctx, config.projectId), undefined, undefined, dbGrant, actionExecution, traceSession.factoryTelemetry);
  const keepAliveAction = request.method === 'POST' && url.pathname.startsWith('/api/server-action/') && Boolean(config.platformExecution);
  const response = await (keepAliveAction ? keepAlive(runWork) : runWork);
  const answered = finishRunnerResponse(response, traceSession, { actionTrace, waitUntil, shared: previewToken !== null });
  const finalResponse = look.on ? asLooked(request, answered, !isEditingSurface(url, config)) : answered;
  return withServerTiming(finalResponse, timing);
}

async function serveHostRequest<C extends IHostConfig>(input: IServeHostContext<C>): Promise<Response> {
  const cleanRequest = stripHostRouting(input.request);
  const waitUntil = input.ctx?.waitUntil ? (work: Promise<unknown>) => input.ctx!.waitUntil!(work) : undefined;
  const keepAlive: TKeepAlive = <T>(work: Promise<T>): Promise<T> => {
    waitUntil?.(work.then(() => undefined, () => undefined));
    return work;
  };
  const execution = createHostExecution(input.config);
  const run = async (inward: Request, executionOverride?: TRequestExecution): Promise<Response> => input.runner.fetch(
    inward, undefined, hostGrantThrough(input.ctx, undefined, await input.config.preview?.held() ?? undefined), waitUntil,
    secretsThrough(input.ctx, input.config.projectId), undefined, undefined, input.config.projectId ? input.config.databaseGrant?.(input.config.projectId, input.ctx) : undefined, executionOverride ?? execution,
  );
  const preGate = await resolvePreGateDoors(
    { ...input, request: cleanRequest },
    { keepAlive, run, again: (inner, config) => serveHostRequest({ ...input, request: inner, config }) },
  );
  if (preGate.response) return preGate.response;
  const url = new URL(preGate.request.url);
  const previewGate = await checkPreviewGate(preGate.request, url, preGate.config);
  if (previewGate.response) return previewGate.response;
  return serveThroughRunner({
    request: preGate.request, url, config: preGate.config, runner: input.runner, ctx: input.ctx,
    execution, run, waitUntil, keepAlive, previewToken: previewGate.previewToken,
  });
}

export async function serveHost<C extends IHostConfig>(
  ...args: [request: Request, config: C, runner: FactoryGate, ctx: IHostContext | undefined, extension?: IHostExtension<C> | null]
): Promise<Response> {
  const [request, config, runner, ctx, extension = null] = args;
  try {
    return await serveHostRequest({ request, config, runner, ctx, extension });
  } catch (error) {
    if (!(error instanceof IdentityError)) throw error;
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers: { 'cache-control': 'no-store' } });
  }
}
