import type { IHostPreview } from '../bridges/hostPreview';
import { hostStoreReadsThrough } from '../bridges/hostResourceStore';
import type { IResourceReadAuthorityBinding, IStoreReadIdentity } from '../bridges/hostResourceStore';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import type { ISiteCode, TActionCapability } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IExecutionTarget, TRequestExecution } from '@mosetta/server/factoryGate';
import { callerOutboundThrough } from './callerOutbound';
import type { ICallerDestination } from './callerOutbound';
import { runUnmeasured } from './hostActionTelemetry';
import type { TActionMeasure } from './hostActionTelemetry';
import type { IHostConfig } from './hostConfigTypes';
import { TELEMETRY_PATH } from './hostTelemetry';
import { DOMAINS_PATH } from '../platform/projectDomainsHttp';

/** A service must hold this explicit palette grant to call the project telemetry tools. */
export const TELEMETRY_SERVICE_GRANT = '@mosetta/editor/telemetry';

export const TELEMETRY_CALLBACK_DOORS: ICallerDestination['paths'] = [
  { path: `${TELEMETRY_PATH}/schema`, methods: ['GET'] },
  { path: `${TELEMETRY_PATH}/query`, methods: ['POST'] },
  { path: `${TELEMETRY_PATH}/alerts/active`, methods: ['GET'] },
  { path: `${TELEMETRY_PATH}/dashboards`, methods: ['GET', 'POST'] },
];

const DOMAIN_ACTION_METHODS = new Map([
  ['listProjectDomains', 'GET'], ['addProjectDomain', 'POST'],
  ['verifyProjectDomain', 'PUT'], ['removeProjectDomain', 'DELETE'],
]);

export interface IHostCallbackDoors {
  readonly content?: boolean;
  readonly telemetry?: boolean;
  readonly domainMethod?: string;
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
  const { content, telemetry, domainMethod } = typeof doors === 'boolean' ? { content: doors } : doors;
  const destinations: ICallerDestination[] = [{ origin, paths: [
    { path: '/api/server-action', prefix: true, methods: ['GET', 'HEAD', 'POST'] },
    ...['project', 'tools', 'scopes', 'services', 'repositories'].map((name) => ({ path: '/__mosetta__/' + name, methods: ['GET'] })),
    { path: '/__mosetta__/invitations', methods: ['GET', 'POST'] },
    { path: '/__mosetta__/preview/share', methods: ['POST'] },
    { path: '/__mosetta__/preview/open', methods: ['GET'] },
    ...(telemetry ? TELEMETRY_CALLBACK_DOORS : []),
    ...(content && domainMethod ? [{ path: DOMAINS_PATH, methods: [domainMethod] }] : []),
    ...(content ? [{ path: SITE_ICON_COMMAND_PATH, methods: ['POST'] }, { path: CONTENT_COMMAND_PATH, methods: ['POST'] }, { path: PROJECT_MEMORY_PATH, methods: ['POST'] }, ...['upload', 'complete', 'publish', 'share'].map((name) => ({ path: '/__mosetta__/media/' + name, methods: ['POST'] })), { path: '/__mosetta__/media/resource', prefix: true, methods: ['GET', 'HEAD'] }] : []),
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

interface ICapabilityEvaluation {
  readonly denied?: TActionCapability;
  readonly needsStore: boolean;
  readonly needsOutbound: boolean;
  readonly stripBlock: boolean;
}

async function evaluateCapabilities(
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
  return {
    needsStore: granted.has('content.read'),
    needsOutbound: granted.has('host.outbound'),
    stripBlock: !granted.has('block.settings'),
  };
}

function capabilityForbiddenResponse(capability: TActionCapability): Response {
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
  context: { readonly origin: string; readonly ctx: IHostContext | undefined },
): Promise<Awaited<ReturnType<typeof hostStoreReadsThrough>> | undefined> {
  if (!config.resourceReadAuthority || !config.projectId) return undefined;
  const forwardIdentity: IStoreReadIdentity = {
    forward: (forwardTarget, send) => {
      if (!identity.forward) throw new IdentityError('INVALID_CONFIG');
      return identity.forward(forwardTarget, send);
    },
  };
  const preview = config.preview ? await config.preview.held() : null;
  return hostStoreReadsThrough(forwardIdentity, config.projectId, context.origin, config.resourceReadAuthority, context.ctx, preview ?? undefined);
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
  const policy = config.contentSourcePolicy;
  const [store, content, child] = await Promise.all([
    input.skipStore ? Promise.resolve(undefined) : measure('callback.content-read', () => resolveStoreReadGrant(identity, config, { origin: input.origin, ctx: input.ctx })),
    !input.skipCallback && policy ? measure('callback.source', () => policy.bind(input.target, 'content')) : Promise.resolve(null),
    input.skipCallback ? Promise.resolve(null) : measure('callback.delegate', () => identity.delegate({ via: 'tile:' + input.target.moduleId, projects: [{ projectId: config.projectId! }] })),
  ]);
  return { store, content, child };
}

function buildCallbackOutbound(
  request: Request,
  config: IHostExecutionConfig,
  input: {
    readonly origin: string;
    readonly ctx: IHostContext | undefined;
    readonly actionName?: string | null;
    readonly content: Awaited<ReturnType<Pick<IRootSourcePolicyPort, 'bind'>['bind']>> | null;
    readonly child: IIdentityDelegatedAccess | null;
  },
): ReturnType<typeof callerOutboundThrough> {
  return callerOutboundThrough(input.ctx, {
    credential: input.child?.accessToken ?? null,
    ...(input.content ? { content: input.content } : {}),
    expiresAtMs: input.child ? input.child.expiresAt * 1000 : null,
    destinations: hostCallbackDestinations(input.origin, config.siteCode, {
      content: input.content !== null,
      domainMethod: config.domainsAvailable && input.actionName ? DOMAIN_ACTION_METHODS.get(input.actionName) : undefined,
    }),
    clientAddress: config.clientIp ? config.clientIp(request) ?? null : request.headers.get('cf-connecting-ip'),
  });
}

/** After routing and inward identity admission, evaluate declarative capabilities and mint only requested grants. */
export function hostExecutionOf(
  identity: IHostCallbackIdentity,
  config: IHostExecutionConfig,
  ctx: IHostContext | undefined,
): NonNullable<IHostConfig['execution']> {
  return async (request, target, measure = runUnmeasured) => {
    if (typeof ctx?.exports?.CallerOutbound !== 'function') return { request, callerOutbound: null };
    if (!config.projectId) throw new IdentityError('INVALID_CONFIG');
    const caller = await measure('callback.caller', () => identity.callbackCaller());
    if (caller && caller.current.projectId !== config.projectId) throw new IdentityError('INVALID_CONFIG');
    const evaluated = await evaluateCapabilities(target, config.capabilityPolicy);
    if (evaluated.denied) return capabilityForbiddenResponse(evaluated.denied);
    const blockFlag = evaluated.stripBlock ? { stripBlock: true as const } : {};
    if (!evaluated.needsStore && !evaluated.needsOutbound) {
      return { request, callerOutbound: null, ...blockFlag };
    }
    const url = new URL(request.url);
    const grants = await resolveExecutionGrants(identity, config, {
      origin: url.origin,
      ctx,
      target,
      hasAllowances: Boolean(caller?.current.may.length),
      skipStore: !evaluated.needsStore,
      skipCallback: !evaluated.needsOutbound,
      measure,
    });
    const callback = evaluated.needsOutbound
      ? buildCallbackOutbound(request, config, {
        origin: url.origin, ctx, actionName: target.actionName, content: grants.content, child: grants.child,
      })
      : null;
    return { request, ...(grants.store ? { store: grants.store } : {}), callerOutbound: callback, ...blockFlag };
  };
}
