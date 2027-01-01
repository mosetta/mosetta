import { PREVIEW_OPEN_PATH } from '@mosetta/content/preview';
import { IdentityError } from '@mosetta/identity';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IHostContext, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import { SqlMediaPage } from '@mosetta/tenancy';
import type { IProjectRecord } from '@mosetta/tenancy';
import { issuePreview, openPreview } from '../authorities/previewAuthority';
import type { IRootPreviewReadConfig } from '../authorities/previewAuthority';
import { captureResourceRead } from '../authorities/resourceReadRuntime';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import { hostPreviewOf } from '../bridges/hostPreview';
import type { IPreviewInvocationProps, IResourceReadInvocationProps } from '../bridges/internalProps';
import type { TRootSourceSlot } from '../bridges/sourcePolicyPort';
import { PREVIEW_SHARE_PATH } from '../host/gateKeeper';
import { hostMediaPath } from '../host/hostConfigTypes';
import { hostExecutionOf } from '../host/hostExecution';
import { personalExecutionOf } from '../host/personalExecution';
import { platformAttachmentOf } from '../host/platformExecution';
import { projectCapabilityAdmissionOf } from '../host/projectCapabilityAdmission';
import { IdentityReplies } from '../internal/internalAuth';
import { externalManagedPagesOf } from '../platform/externalManagedPages';
import { PROJECT_PATH } from '../platform/project';
import type { IProjectConfig } from '../platform/project';
import type { IStandaloneHostIdentity } from './hostWiring';
import type { IPortablePlatformConfig } from './platformWiringConfig';
import type { IPlatformServeOptions } from './platformWiringServe';

function classifyResourceReadCause(error: unknown): string {
  const stack = error instanceof Error ? (error.stack ?? '').slice(0, 8192) : '';
  if (stack.includes('CurrentProjectAccess')) return 'CURRENT_ACCESS';
  if (stack.includes('SqlIdentitySessions')) return 'IDENTITY_SQL';
  if (stack.includes('IdentityCallerProfiles')) return 'PROFILE_WINDOW';
  if (stack.includes('FixedCredentialStoreReadAuthority')) return 'READ_AUTHORITY';
  return 'UNKNOWN';
}

function defaultResourceReadBinder(
  resourceReadConfig: () => IRootResourceRuntimeConfig,
): NonNullable<IPlatformServeOptions['bindResourceRead']> {
  return async (...[ctx, projectId, originalPass, listTrace]) => {
    const started = Date.now();
    try {
      const entry = ctx?.exports?.ResourceReadInvocation as ((opts: { props: IResourceReadInvocationProps }) => { fetch(req: Request): Promise<Response> }) | undefined;
      if (typeof entry !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
      return entry({ props: await captureResourceRead(resourceReadConfig(), projectId, originalPass, listTrace) });
    } catch (error) {
      console.warn('[mosetta] Resource read rejected', {
        phase: 'RESOURCE_READ_BIND',
        cause: classifyResourceReadCause(error),
        code: error instanceof IdentityError ? error.code : 'UNEXPECTED',
        elapsedMs: Date.now() - started,
      });
      throw error;
    }
  };
}

function defaultPreviewBinder(
  previewReadConfig: () => IRootPreviewReadConfig,
): NonNullable<IPlatformServeOptions['bindPreview']> {
  return async (...args: [ctx: IHostContext | undefined, projectId: string, selected: string, grant: IPreviewResourceGrant]) => {
    const [ctx, projectId, selected, grant] = args;
    const entry = ctx?.exports?.PreviewRead as ((opts: { props: IPreviewInvocationProps }) => { fetch(req: Request): Promise<Response> }) | undefined;
    if (typeof entry !== 'function') throw new IdentityError('IDENTITY_UNAVAILABLE');
    const bound = await openPreview(previewReadConfig(), projectId, selected, grant);
    return { reader: entry({ props: bound.props }), isolationKey: bound.isolationKey };
  };
}

function needsMediaRoute(pathname: string): boolean {
  return hostMediaPath(pathname) || pathname === PROJECT_PATH || pathname === PREVIEW_SHARE_PATH || pathname === PREVIEW_OPEN_PATH;
}

/** Attaches per-request authorities, preview, media, and service call ports for shared platform sites. */
export async function assemblePlatformEventConfig(
  request: Request,
  options: IPlatformServeOptions,
  context: {
    readonly url: URL;
    readonly project: IProjectRecord;
    readonly platform: IPortablePlatformConfig;
    readonly config: IProjectConfig;
    readonly siteFetch: typeof fetch;
    readonly serviceFetch?: typeof fetch;
    readonly identity: IStandaloneHostIdentity | null;
    readonly freshRegistry?: boolean;
  },
): Promise<IProjectConfig> {
  const { url, project, platform, config, siteFetch, serviceFetch, identity } = context;
  // Anonymous GETs use the public project cache for renders. A routed endpoint is an action too,
  // so only then replace that snapshot with a strong record, memoized per event (O(1) SQL across batch providers).
  let strongProject: Promise<IProjectRecord | null> | null = null;
  const actionCapabilityAdmission = projectCapabilityAdmissionOf(() => (
    strongProject ??= context.freshRegistry
      ? Promise.resolve(project)
      : options.platformConfig({ freshRegistry: true }).registry.byId(project.id)
  ), { trustedServiceSources: platform.trustedServiceSources });
  const bindResourceRead = options.bindResourceRead ?? defaultResourceReadBinder(options.resourceReadConfig);
  const bindPreview = options.bindPreview ?? defaultPreviewBinder(options.previewReadConfig);
  const preview = hostPreviewOf(request, project.id, identity, {
    issue: (...issueArgs: [id: string, pass: string, selected: string, expires: number]) => {
      const [id, pass, selected, expires] = issueArgs;
      return IdentityReplies.capture(() => issuePreview(options.previewConfig(), id, pass, selected, expires));
    },
    open: (id, selected, grant) => IdentityReplies.capture(() => bindPreview(options.ctx, id, selected, grant)),
  }, config.sessionSecret);
  const eventBase: IProjectConfig = {
    ...config,
    ...(config.externalTileHosts && url.pathname === '/__mosetta__/distributions/external' ? {
      externalTileHosts: {
        ...config.externalTileHosts,
        ...externalManagedPagesOf({
          database: () => options.resourceReadConfig().database, project, providers: config.providers,
          store: config.externalTileHosts.store ?? null, fetch: options.contentFetch(), origin: url.origin,
          storeTemplate: platform.storeTemplate, codeBase: config.providerOrigin, trustedServiceSources: platform.trustedServiceSources,
        }),
      },
    } : {}),
    preview,
    resourceReadAuthority: { bindStore: (id, token, trace) => bindResourceRead(options.ctx, id, token, trace) },
    sourcePolicies: options.sourcePolicies(),
    contentSourcePolicy: {
      bind: (target: IExecutionTarget, slot: TRootSourceSlot) => options.contentSourcePolicy()?.bind(target, slot) ?? Promise.resolve(null),
    },
  };
  const personalRuntime = options.personalPlatformRuntime();
  const mediaFetch = needsMediaRoute(url.pathname) && await options.mediaAvailable(project.id)
    ? options.createMediaFetch(project.id, url.origin, identity, config.sessionSecret, options.contentSource)
    : undefined;
  const clientIp = options.clientIp;
  return {
    ...eventBase,
    actionCapabilityAdmission,
    contentCommands: identity
      ? (inner: Request) => identity.forward(inner, (forwarded) => options.contentFor(project.id, platform, options.contentSource).handle(forwarded))
      : null,
    siteIcon: identity
      ? (inner: Request) => identity.forward(inner, (forwarded) => options.siteIconFor(project.id, platform, options.contentSource).handle(forwarded))
      : null,
    projectMemoryCommands: identity
      ? (inner: Request) => identity.forward(inner, (forwarded) => {
        if (!options.contentSource) throw new IdentityError('FORBIDDEN');
        return options.projectMemoryFor(project.id, platform, options.contentSource).fetch(forwarded);
      })
      : null,
    mediaFetch,
    mediaDimensions: (lookup) => new SqlMediaPage(options.resourceReadConfig().database).findDimensions(project.id, lookup),
    ...(identity ? {
      identity,
      execution: hostExecutionOf(identity, { ...eventBase, domainsAvailable: Boolean(eventBase.domains) }, options.ctx),
      platformExecution: platformAttachmentOf(identity, project.id, options.controlAuthority(), options.ctx, clientIp),
      ...(personalRuntime ? { personalExecution: personalExecutionOf(identity, project.id, personalRuntime.policies(), options.ctx, clientIp) } : {}),
    } : {}),
    serviceCall: options.service
      ? options.service.admit
      : options.createServiceCall({ project, origin: url.origin, config, siteFetch: serviceFetch ?? siteFetch, platform, identity, ctx: options.ctx }),
  };
}
