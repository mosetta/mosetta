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

const EDITOR_CONTENT_MODULE_RE = /^_ns_mosetta-editor_t_server_n_content_v_[0-9_]+$/;
const CATALOG_ONLY_CONTENT_ACTIONS = new Set(['listComponents', 'paletteRoles', 'paletteDrafts']);
const MUTATION_ONLY_CONTENT_ACTIONS = new Set([
  'createPage', 'savePageDraft', 'publishPage', 'discardPageDraft',
  'deletePage', 'movePage', 'createPageDraft', 'forkPageDraft',
  'publishedPrefabs', 'prefabTrees',
]);

/** After routing and inward identity admission, mint a finite callback pass for this action. */
export function hostExecutionOf(identity: IHostCallbackIdentity, config: { readonly preview?: IHostPreview; readonly resourceReadAuthority?: IResourceReadAuthorityBinding; readonly projectId?: string | null; readonly siteCode?: ISiteCode | null; readonly sourcePolicies?: IRootSourcePolicies; readonly contentSourcePolicy?: Pick<IRootSourcePolicyPort, 'bind'>; readonly clientIp?: (request: Request) => string | undefined },
  ctx: IHostContext | undefined): TRequestExecution {
  return async (request, target) => {
    // Without a private host bridge the SDK has anonymous network access only. Never put a
    // credential in SITE metadata or a cached globalOutbound to substitute for this port.
    if (typeof ctx?.exports?.CallerOutbound !== 'function') return { request, callerOutbound: null };
    if (!config.projectId) throw new IdentityError('INVALID_CONFIG');
    const caller = await identity.callbackCaller();
    if (caller && caller.current.projectId !== config.projectId) throw new IdentityError('INVALID_CONFIG');
    const url = new URL(request.url);
    const actionMatch = /^\/api\/server-action\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    const editorAction = actionMatch && EDITOR_CONTENT_MODULE_RE.test(actionMatch[1]) ? actionMatch[2] : null;
    if (editorAction && CATALOG_ONLY_CONTENT_ACTIONS.has(editorAction)) {
      return { request, callerOutbound: null };
    }
    const hasAllowances = Boolean(caller?.current.may.length);
    const skipStoreRead = editorAction !== null && MUTATION_ONLY_CONTENT_ACTIONS.has(editorAction);
    const [store, content, child] = await Promise.all([
      caller && hasAllowances && config.resourceReadAuthority && !skipStoreRead
        ? config.preview?.held().then((preview) => hostStoreReadsThrough({ forward: (forwardTarget, send) => {
          if (!identity.forward) throw new IdentityError('INVALID_CONFIG');
          return identity.forward(forwardTarget, send);
        } }, config.projectId!, url.origin, config.resourceReadAuthority!, ctx, preview ?? undefined))
          ?? hostStoreReadsThrough({ forward: (forwardTarget, send) => {
            if (!identity.forward) throw new IdentityError('INVALID_CONFIG');
            return identity.forward(forwardTarget, send);
          } }, config.projectId, url.origin, config.resourceReadAuthority, ctx, undefined)
        : Promise.resolve(undefined),
      caller && hasAllowances && config.contentSourcePolicy
        ? config.contentSourcePolicy.bind(target, 'content')
        : Promise.resolve(null),
      hasAllowances
        ? identity.delegate({ via: 'tile:' + target.moduleId, projects: [{ projectId: config.projectId }] })
        : Promise.resolve(null),
    ]);
    const callback = callerOutboundThrough(ctx, { credential: child?.accessToken ?? null, ...(content ? { content } : {}), expiresAtMs: child ? child.expiresAt * 1000 : null,
      destinations: hostCallbackDestinations(url.origin, config.siteCode, content !== null),
      clientAddress: config.clientIp ? config.clientIp(request) ?? null : request.headers.get('cf-connecting-ip') });
    return { request, ...(store ? { store } : {}), callerOutbound: callback };
  };
}
