import { parseTileId } from '@mosetta/core/naming';
import type { IHostPreview } from '../bridges/hostPreview';
import { hostStoreReadsThrough } from '../bridges/hostResourceStore';
import type { IResourceReadAuthorityBinding, IStoreReadIdentity } from '../bridges/hostResourceStore';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import type { IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import type { ISiteCode } from '@mosetta/server-action/core';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { TRequestExecution } from '@mosetta/server/factoryGate';
import { callerOutboundThrough } from './callerOutbound';
import type { ICallerDestination } from './callerOutbound';
import { runUnmeasured } from './hostActionTelemetry';
import type { TActionMeasure } from './hostActionTelemetry';
import type { IHostConfig } from './hostConfigTypes';

/** The actual event's identity adapter, never an application-provided proof or role list. */
export interface IHostCallbackIdentity {
  forward?: IStoreReadIdentity['forward'];
  caller?(): Promise<IIdentityRequestCaller | null>;
  callbackCaller(): Promise<IIdentityRequestCaller | null>;
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
}

/** Standard editor callbacks. A callback cannot select another site's palette or a secret door. */
export function hostCallbackDestinations(origin: string, code?: ISiteCode | null, content = false): readonly ICallerDestination[] {
  const destinations: ICallerDestination[] = [{ origin, paths: [
    { path: '/api/server-action', prefix: true, methods: ['GET', 'HEAD', 'POST'] },
    ...['project', 'tools', 'scopes', 'services', 'repositories'].map((name) => ({ path: '/__mosetta__/' + name, methods: ['GET'] })),
    { path: '/__mosetta__/invitations', methods: ['GET', 'POST'] },
    { path: '/__mosetta__/preview/share', methods: ['POST'] },
    { path: '/__mosetta__/preview/open', methods: ['GET'] },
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

const ACTION_NAME_RE = /^[A-Za-z0-9_.-]+$/;
const CATALOG_ONLY_CONTENT_ACTIONS = new Set(['listComponents', 'paletteRoles', 'paletteDrafts']);
const STORE_ONLY_CONTENT_ACTIONS = new Set(['listPages', 'loadPage', 'loadPageDraft', 'projectConfig']);
const MUTATION_ONLY_CONTENT_ACTIONS = new Set([
  'createPage', 'savePageDraft', 'publishPage', 'discardPageDraft',
  'deletePage', 'movePage', 'createPageDraft', 'forkPageDraft',
  'publishedPrefabs', 'prefabTrees',
]);

interface IHostExecutionConfig {
  readonly preview?: IHostPreview;
  readonly resourceReadAuthority?: IResourceReadAuthorityBinding;
  readonly projectId?: string | null;
  readonly siteCode?: ISiteCode | null;
  readonly sourcePolicies?: IRootSourcePolicies;
  readonly contentSourcePolicy?: Pick<IRootSourcePolicyPort, 'bind'>;
  readonly clientIp?: (request: Request) => string | undefined;
}

function editorActionOf(pathname: string): { readonly tile: 'content' | 'memory'; readonly action: string } | null {
  if (!pathname.startsWith('/api/server-action/')) return null;
  const rest = pathname.slice('/api/server-action/'.length);
  const slash = rest.lastIndexOf('/');
  if (slash <= 0) return null;
  const fullId = rest.slice(0, slash);
  const action = rest.slice(slash + 1);
  if (!ACTION_NAME_RE.test(action) || action === '.' || action === '..') return null;
  const parsed = parseTileId(fullId);
  if (!parsed || parsed.pkg !== '@mosetta/editor' || parsed.facet !== 'server' || parsed.version === 'live') return null;
  return parsed.tile === 'content' || parsed.tile === 'memory' ? { tile: parsed.tile, action } : null;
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
    readonly content: Awaited<ReturnType<Pick<IRootSourcePolicyPort, 'bind'>['bind']>> | null;
    readonly child: IIdentityDelegatedAccess | null;
  },
): ReturnType<typeof callerOutboundThrough> {
  return callerOutboundThrough(input.ctx, {
    credential: input.child?.accessToken ?? null,
    ...(input.content ? { content: input.content } : {}),
    expiresAtMs: input.child ? input.child.expiresAt * 1000 : null,
    destinations: hostCallbackDestinations(input.origin, config.siteCode, input.content !== null),
    clientAddress: config.clientIp ? config.clientIp(request) ?? null : request.headers.get('cf-connecting-ip'),
  });
}

function editorGrantFlags(pathname: string): {
  readonly catalogOnly: boolean;
  readonly skipStore: boolean;
  readonly skipCallback: boolean;
} {
  const editor = editorActionOf(pathname);
  if (!editor) return { catalogOnly: false, skipStore: false, skipCallback: false };
  if (editor.tile === 'memory') return { catalogOnly: false, skipStore: true, skipCallback: false };
  return {
    catalogOnly: CATALOG_ONLY_CONTENT_ACTIONS.has(editor.action),
    skipStore: MUTATION_ONLY_CONTENT_ACTIONS.has(editor.action),
    skipCallback: STORE_ONLY_CONTENT_ACTIONS.has(editor.action),
  };
}

/** After routing and inward identity admission, mint a finite callback pass for this action. */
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
    const url = new URL(request.url);
    const flags = editorGrantFlags(url.pathname);
    if (flags.catalogOnly) return { request, callerOutbound: null };
    const grants = await resolveExecutionGrants(identity, config, {
      origin: url.origin,
      ctx,
      target,
      hasAllowances: Boolean(caller?.current.may.length),
      skipStore: flags.skipStore,
      skipCallback: flags.skipCallback,
      measure,
    });
    const callback = flags.skipCallback ? null : buildCallbackOutbound(request, config, { origin: url.origin, ctx, content: grants.content, child: grants.child });
    return { request, ...(grants.store ? { store: grants.store } : {}), callerOutbound: callback };
  };
}
