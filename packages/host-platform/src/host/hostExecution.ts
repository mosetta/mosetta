import type { IHostPreview } from '../bridges/hostPreview';
import { parseTileId } from '@mosetta/core/naming';
import { hostStoreReadsThrough } from '../bridges/hostResourceStore';
import type { IResourceReadAuthorityBinding, IStoreReadIdentity } from '../bridges/hostResourceStore';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import type { ISiteCode, TActionCapability } from '@mosetta/server-action/core';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IExecutionTarget, TRequestExecution } from '@mosetta/server/factoryGate';
import { callerOutboundThrough } from './callerOutbound';
import type { ICallerDestination } from './callerOutbound';
import { runUnmeasured } from './hostActionTelemetry';
import type { TActionMeasure } from './hostActionTelemetry';
import type { IHostConfig } from './hostConfigTypes';
import { COLLECTOR } from '../palettes/installedServices';
import { serviceExecution } from './paletteService';
import { requiresPaletteConsent } from './paletteMcp';
import { SETTINGS_MIGRATE_PATH } from '../authorities/content/migrationIsolateRunner';
import { DOMAINS_PATH } from '../platform/projectDomainsHttp';
import { EXTERNAL_CODE_PATH } from '../palettes/externalCodeStore';

const DOMAIN_ACTION_METHODS = new Map([
  ['listProjectDomains', 'GET'], ['addProjectDomain', 'POST'],
  ['verifyProjectDomain', 'PUT'], ['removeProjectDomain', 'DELETE'],
]);

export interface IHostCallbackDoors {
  readonly content?: boolean;
  readonly domainMethod?: string;
  readonly externalCatalog?: boolean;
}

/** The actual event's identity adapter, never an application-provided proof or role list. */
export interface IHostCallbackIdentity {
  forward?: IStoreReadIdentity['forward'];
  caller?(): Promise<IIdentityRequestCaller | null>;
  callbackCaller(): Promise<IIdentityRequestCaller | null>;
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

/** Standard editor callbacks. A callback cannot select another site's palette or a secret door. */
export function hostCallbackDestinations(
  origin: string,
  code?: ISiteCode | null,
  doors: IHostCallbackDoors | boolean = false,
): readonly ICallerDestination[] {
  const { content, domainMethod, externalCatalog } = typeof doors === 'boolean' ? { content: doors } : doors;
  const destinations: ICallerDestination[] = [{ origin, paths: [
    { path: '/api/server-action', prefix: true, methods: ['GET', 'HEAD', 'POST'] },
    ...['project', 'tools', 'scopes', 'services', 'repositories'].map((name) => ({ path: '/__mosetta__/' + name, methods: ['GET'] })),
    { path: '/__mosetta__/distributions/capabilities', methods: ['GET'] },
    ...(externalCatalog ? [{ path: EXTERNAL_CODE_PATH, prefix: true, methods: ['GET', 'HEAD'] }] : []),
    { path: '/__mosetta__/invitations', methods: ['GET', 'POST'] },
    { path: '/__mosetta__/preview/share', methods: ['POST'] },
    { path: '/__mosetta__/preview/open', methods: ['GET'] },
    ...(content && domainMethod ? [{ path: DOMAINS_PATH, methods: [domainMethod] }] : []),
    ...(content ? [{ path: SETTINGS_MIGRATE_PATH, methods: ['POST'] }, { path: SITE_ICON_COMMAND_PATH, methods: ['POST'] }, { path: CONTENT_COMMAND_PATH, methods: ['POST'] }, { path: PROJECT_MEMORY_PATH, methods: ['POST'] }, ...['upload', 'complete', 'publish', 'share'].map((name) => ({ path: '/__mosetta__/media/' + name, methods: ['POST'] })), { path: '/__mosetta__/media/resource', prefix: true, methods: ['GET', 'HEAD'] }] : []),
  ] }];
  if (code) {
    const paths = [
      { path: '/v1/palettes/' + code.palette, prefix: true, methods: ['GET', 'POST'] },
      { path: '/v1/code/palettes/' + code.palette, prefix: true, methods: ['POST'] },
      { path: '/v1/builds/palettes/' + code.palette, methods: ['POST'] },
    ];
    const same = destinations.find((one) => one.origin === code.api);
    if (same) destinations[destinations.indexOf(same)] = { origin: same.origin, paths: [...same.paths, ...paths] };
    else destinations.push({ origin: code.api, paths });
  }
  return destinations;
}

/** Policy hook controlling whether a target action is allowed a given host capability (extension point for per-project overrides). */
export type TCapabilityPolicy = (
  target: IExecutionTarget,
  capability: TActionCapability,
) => boolean | Promise<boolean>;

interface IHostExecutionConfig {
  readonly paletteService?: IHostConfig['paletteService'];
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly preview?: IHostPreview;
  readonly resourceReadAuthority?: IResourceReadAuthorityBinding;
  readonly projectId?: string | null;
  readonly siteCode?: ISiteCode | null;
  readonly domainsAvailable?: boolean;
  readonly sourcePolicies?: IRootSourcePolicies;
  readonly contentSourcePolicy?: Pick<IRootSourcePolicyPort, 'bind'>;
  readonly clientIp?: (request: Request) => string | undefined;
  readonly capabilityPolicy?: TCapabilityPolicy;
}

const OUTBOUND_CAPABILITIES: readonly TActionCapability[] = ['host.outbound', 'content.write', 'media.read', 'media.write', 'previews.share', 'code.read', 'code.manage', 'repositories.read', 'actions.invoke'];

export interface ICapabilityEvaluation {
  readonly denied?: TActionCapability;
  readonly needsStore: boolean;
  readonly needsOutbound: boolean;
  readonly stripBlock: boolean;
}

export async function evaluateCapabilities(
  target: IExecutionTarget,
  policy: TCapabilityPolicy | undefined,
): Promise<ICapabilityEvaluation> {
  // Legacy fallback for pre-capability manifests and `@DiServerEndpoint` handlers (no action capabilities array).
  if (target.capabilities === undefined) {
    const [needsStore, needsOutbound, allowBlock] = policy
      ? await Promise.all([
        Promise.resolve(policy(target, 'content.read')),
        Promise.resolve(policy(target, 'host.outbound')),
        Promise.resolve(policy(target, 'block.settings')),
      ])
      : [true, true, true];
    return { needsStore: Boolean(needsStore), needsOutbound: Boolean(needsOutbound), stripBlock: !allowBlock };
  }
  const granted = new Set<TActionCapability>();
  for (const cap of target.capabilities) {
    if (policy && !(await policy(target, cap))) {
      return { denied: cap, needsStore: false, needsOutbound: false, stripBlock: true };
    }
    granted.add(cap);
  }
  for (const cap of target.optionalCapabilities ?? []) {
    if (!policy || (await policy(target, cap))) granted.add(cap);
  }
  const localRead = ['listPages', 'loadPage', 'loadPageDraft', 'projectConfig', 'refreshLiveSite', 'toolListPages', 'toolReadPage', 'toolReadNode'].includes(target.actionName ?? '')
    && parseTileId(target.moduleId)?.pkg === '@mosetta/editor';
  return {
    needsStore: granted.has('content.read'),
    needsOutbound: OUTBOUND_CAPABILITIES.some((cap) => granted.has(cap)) || (granted.has('admin.api') && !localRead),
    stripBlock: !granted.has('block.settings'),
  };
}

export function capabilityForbiddenResponse(capability: TActionCapability): Response {
  return new Response(
    JSON.stringify({
      error: {
        code: 'FORBIDDEN',
        capability,
        message: `Action capability "${capability}" is disabled by host policy`,
      },
    }),
    { status: 403, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

async function resolveStoreReadGrant(
  identity: IHostCallbackIdentity,
  config: IHostExecutionConfig,
  context: { readonly origin: string; readonly ctx: IHostContext | undefined; readonly listTrace?: TActionMeasure['listTrace'] },
): Promise<Awaited<ReturnType<typeof hostStoreReadsThrough>> | undefined> {
  if (!config.resourceReadAuthority || !config.projectId) return undefined;
  const forwardIdentity: IStoreReadIdentity = {
    forward: (forwardTarget, send) => {
      if (!identity.forward) throw new IdentityError('INVALID_CONFIG');
      return identity.forward(forwardTarget, send);
    },
  };
  const preview = config.preview ? await config.preview.held() : null;
  return hostStoreReadsThrough(forwardIdentity, config.projectId, context.origin, config.resourceReadAuthority, context.ctx, preview ?? undefined, context.listTrace);
}

function externalTarget(target: IExecutionTarget): boolean {
  return target.source.provider?.startsWith('ext/') ?? false;
}

async function resolveExecutionGrants(
  identity: IHostCallbackIdentity,
  config: IHostExecutionConfig,
  input: {
    readonly origin: string;
    readonly ctx: IHostContext | undefined;
    readonly target: Parameters<TRequestExecution>[1];
    readonly hasAllowances: boolean;
    readonly skipStore: boolean;
    readonly skipCallback: boolean;
    readonly measure: TActionMeasure;
  },
): Promise<{
  readonly store: Awaited<ReturnType<typeof hostStoreReadsThrough>> | undefined;
  readonly content: Awaited<ReturnType<Pick<IRootSourcePolicyPort, 'bind'>['bind']>> | null;
  readonly child: IIdentityDelegatedAccess | null;
}> {
  if (!input.hasAllowances) return { store: undefined, content: null, child: null };
  const { measure } = input;
  const service = requiresPaletteConsent(parseTileId(input.target.moduleId)?.pkg ?? '');
  const policy = externalTarget(input.target) || service ? undefined : config.contentSourcePolicy;
  const [store, content, child] = await Promise.all([
    input.skipStore ? Promise.resolve(undefined) : measure('callback.content-read', () => resolveStoreReadGrant(identity, config, { origin: input.origin, ctx: input.ctx, listTrace: measure.listTrace })),
    !input.skipCallback && policy ? measure('callback.source', () => policy.bind(input.target, 'content')) : Promise.resolve(null),
    input.skipCallback ? Promise.resolve(null) : measure('callback.delegate', () => identity.delegate({ via: 'tile:' + input.target.moduleId, projects: [{ projectId: config.projectId! }] })),
  ]);
  return { store, content, child };
}

interface IActionCallback {
  readonly origin: string;
  readonly ctx: IHostContext | undefined;
  readonly target: IExecutionTarget;
  readonly content: Awaited<ReturnType<Pick<IRootSourcePolicyPort, 'bind'>['bind']>> | null;
  readonly child: IIdentityDelegatedAccess | null;
}

const forgeOperations = new Map([
  ['readSources', ['GET', 'sources']], ['saveSources', ['POST', 'sources']],
  ['checkCode', ['POST', 'check']], ['buildDraft', ['POST', 'draft']], ['releaseCode', ['POST', 'release']],
]);

function forgeDestination(code: ISiteCode | null | undefined, target: IExecutionTarget): ICallerDestination {
  const operation = forgeOperations.get(target.actionName ?? '');
  if (!code || !operation) throw new IdentityError('FORBIDDEN');
  const [method, verb] = operation;
  return { origin: code.api, paths: [{ path: `/v1/palettes/${code.palette}/${verb}`, methods: [method] }] };
}

function actionCallbackDestinations(config: IHostExecutionConfig, input: IActionCallback): readonly ICallerDestination[] {
  const ref = parseTileId(input.target.moduleId);
  if (ref?.pkg === '@mosetta/forge' && !externalTarget(input.target)) return [forgeDestination(config.siteCode, input.target)];
  if (!externalTarget(input.target)) return hostCallbackDestinations(input.origin, config.siteCode, {
    content: input.content !== null,
    domainMethod: config.domainsAvailable && input.target.actionName ? DOMAIN_ACTION_METHODS.get(input.target.actionName) : undefined,
    externalCatalog: ref?.pkg === '@mosetta/editor' && ref.tile === 'content',
  });
  if (!ref) throw new IdentityError('INVALID_CONFIG');
  // External callbacks can call their release's actions. The system editor's Root and code routes
  // would otherwise let another palette borrow privileged actions using this caller's delegation.
  return [{ origin: input.origin, paths: [{ path: serverActionRoute(`${ref.pkg}@${ref.version}`, ''), prefix: true, methods: ['POST'] }] }];
}

function buildCallbackOutbound(request: Request, config: IHostExecutionConfig, input: IActionCallback): ReturnType<typeof callerOutboundThrough> {
  return callerOutboundThrough(input.ctx, {
    ...(input.target.capabilities?.includes('admin.api') ? { localOnly: true } : {}),
    credential: input.child?.accessToken ?? null,
    ...(input.content ? { content: input.content } : {}),
    expiresAtMs: input.child ? input.child.expiresAt * 1000 : null,
    destinations: actionCallbackDestinations(config, input),
    clientAddress: config.clientIp ? config.clientIp(request) ?? null : request.headers.get('cf-connecting-ip'),
  });
}

function callableExports(ctx: IHostContext | undefined): boolean {
  return typeof ctx?.exports?.CallerOutbound === 'function';
}

function hasProjectAccess(caller: IIdentityRequestCaller | null): boolean {
  return Boolean(caller?.current.may.length);
}

function checkCallerProject(caller: IIdentityRequestCaller | null, projectId: string, target: IExecutionTarget): Response | null {
  if (caller && caller.current.projectId !== projectId) throw new IdentityError('INVALID_CONFIG');
  return target.capabilities?.includes('admin.api') && !hasProjectAccess(caller) ? capabilityForbiddenResponse('admin.api') : null;
}

function maySkipCallback(evaluation: ICapabilityEvaluation, available: boolean): boolean {
  return !available || !evaluation.needsStore && !evaluation.needsOutbound;
}

/** After routing and inward identity admission, evaluate declarative capabilities and mint only requested grants. */
export function hostExecutionOf(
  identity: IHostCallbackIdentity,
  config: IHostExecutionConfig,
  ctx: IHostContext | undefined,
): NonNullable<IHostConfig['execution']> {
  return async (...[request, target, measure = runUnmeasured, evaluation]) => {
    const available = callableExports(ctx);
    if (!evaluation && !config.capabilityPolicy && !available) return { request, callerOutbound: null };
    const evaluated = evaluation ?? await evaluateCapabilities(target, config.capabilityPolicy);
    if (evaluated.denied) return capabilityForbiddenResponse(evaluated.denied);
    const blockFlag = evaluated.stripBlock ? { stripBlock: true as const } : {};
    if (maySkipCallback(evaluated, available)) return { request, callerOutbound: null, ...blockFlag };
    if (!config.projectId) throw new IdentityError('INVALID_CONFIG');
    const caller = await measure('callback.caller', () => identity.callbackCaller());
    const refusal = checkCallerProject(caller, config.projectId, target);
    if (refusal) return refusal;
    const url = new URL(request.url);
    const palette = parseTileId(target.moduleId)?.pkg;
    if (palette === COLLECTOR.palette) {
      return serviceExecution(config, { request, target, ctx, caller, palette, projectId: config.projectId, evaluation: evaluated });
    }
    const grants = await resolveExecutionGrants(identity, config, {
      origin: url.origin,
      ctx,
      target,
      hasAllowances: hasProjectAccess(caller),
      skipStore: !evaluated.needsStore,
      skipCallback: !evaluated.needsOutbound,
      measure,
    });
    const callback = evaluated.needsOutbound
      ? buildCallbackOutbound(request, config, { origin: url.origin, ctx, target, content: grants.content, child: grants.child })
      : null;
    return { request, ...(grants.store ? { store: grants.store } : {}), callerOutbound: callback, ...blockFlag };
  };
}
