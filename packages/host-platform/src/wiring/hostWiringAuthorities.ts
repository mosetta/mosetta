import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { DOMAINS_PATH } from '../platform/projectDomainsHttp';
import type { ITranslator } from '@mosetta/content/i18n-host';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { IdentityError } from '@mosetta/identity';
import type { IIdentityDelegatedAccess, IIdentityDelegationRequest, IIdentityRequestCaller } from '@mosetta/identity';
import type { ISecretsKeyEnv } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import type { IWorkerLoader } from '@mosetta/server/types';
import { hostContentThrough } from '../bridges/hostContent';
import type { IContentAuthorityBinding } from '../bridges/hostContent';
import { hostPreviewOf } from '../bridges/hostPreview';
import type { IPreviewAuthorityBinding } from '../bridges/hostPreview';
import { hostProjectMemoryThrough } from '../bridges/hostProjectMemory';
import type { IProjectMemoryAuthorityBinding } from '../bridges/hostProjectMemory';
import type { IResourceReadAuthorityBinding } from '../bridges/hostResourceStore';
import { hostSiteIconThrough } from '../bridges/hostSiteIcon';
import type { IPersonalAuthorityEnv, IRootPersonalAuthorityBinding } from '../bridges/personalAuthorityPort';
import type { IPlatformAuthorityEnv, IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import { PlatformInternalClient } from '../bridges/platformInternalClient';
import type { IMediaHttpAuthorityBinding } from '../bridges/platformInternalClient';
import type { IRootSourcePolicies } from '../bridges/sourceBindings';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { HOST_PROJECT, hostMediaPath, ProjectConfigError } from '../host/hostConfigTypes';
import type { IHostConfig } from '../host/hostConfigTypes';
import { hostExecutionOf } from '../host/hostExecution';
import type { IHostIdentity } from '../host/hostIdentity';
import { personalAttachmentOf } from '../host/personalAttachment';
import type { IPersonalInvocationIdentity } from '../host/personalExecution';
import { platformAttachmentOf } from '../host/platformExecution';
import type { ITelemetryEnv } from '../host/hostTelemetry';
import type { IHttpFetcher } from '../internal/internalAuth';

/** Portable standalone-host environment fields (zero Cloudflare/DO dependencies). */
export interface IPortableHostEnv extends ISecretsKeyEnv, IPersonalAuthorityEnv, IPlatformAuthorityEnv, ITelemetryEnv {
  /** Plain HTTP fetcher / service binding to mosetta-platform for secret-guarded /internal/platform/* calls. */
  readonly PLATFORM?: IHttpFetcher;
  /** Optional internal base URL for PLATFORM calls (default: `https://platform.internal`). */
  readonly PLATFORM_ORIGIN?: string;
  readonly IDENTITY_ISSUER?: string;
  readonly IDENTITY_INTERNAL_SECRET?: string;
  readonly PREVIEW_AUTHORITY?: IPreviewAuthorityBinding;
  readonly RESOURCE_READ_AUTHORITY?: IResourceReadAuthorityBinding;
  readonly MEDIA_AUTHORITY?: IMediaHttpAuthorityBinding;
  readonly PROJECT_MEMORY_AUTHORITY?: IProjectMemoryAuthorityBinding;
  readonly CONTENT_AUTHORITY?: IContentAuthorityBinding;
  readonly ROOT_SOURCE_POLICIES?: IRootSourcePolicies;
  readonly LOADER?: IWorkerLoader;
  readonly ALLOWED_IPS?: string;
  readonly PROVIDERS?: string;
  readonly PUBLIC_ORIGIN?: string;
  readonly SESSION_SECRET?: string;
  readonly PROJECT_ID?: string;
  readonly AUTH_ORIGIN?: string;
  readonly EDITORS?: string;
  readonly EDIT_PAGES?: string;
  readonly PLATFORM_DOMAIN?: string;
}

export interface IHostPorts {
  readonly translator?: ITranslator | null;
  readonly databaseGrant?: IHostConfig['databaseGrant'];
  readonly clientIp?: IHostConfig['clientIp'];
  readonly telemetryFlushIntervalMs?: number;
}

/** Combined host-request identity contract implemented by IdentityHostAccess. */
export interface IStandaloneHostIdentity extends IHostIdentity, IPersonalInvocationIdentity {
  handleBrowser(): Promise<Response | null>;
  callbackCaller(): Promise<IIdentityRequestCaller | null>;
  delegate(selection: IIdentityDelegationRequest): Promise<IIdentityDelegatedAccess>;
  forward(target: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

export type TMediaFetchCreator<TResult> = (
  ...args: [
    projectId: string,
    origin: string,
    identity: IStandaloneHostIdentity | null,
    authority: IMediaHttpAuthorityBinding,
    sessionSecret: string | null,
    contentSource?: IRootSourceAdmission,
  ]
) => TResult;

/** Constructs the secret-authenticated internal HTTP client to mosetta-platform when configured. */
export function hostPlatformInternalClientOf(
  env: Pick<IPortableHostEnv, 'PLATFORM' | 'PLATFORM_ORIGIN' | 'IDENTITY_INTERNAL_SECRET'>,
): PlatformInternalClient | null {
  if (!env.PLATFORM || !env.IDENTITY_INTERNAL_SECRET) return null;
  return new PlatformInternalClient({
    baseUrl: env.PLATFORM_ORIGIN?.trim() || 'https://platform.internal',
    secret: env.IDENTITY_INTERNAL_SECRET,
    fetch: env.PLATFORM,
  });
}

export const hostContentAuthorityOf = (env: IPortableHostEnv): IContentAuthorityBinding | undefined => env.CONTENT_AUTHORITY ?? hostPlatformInternalClientOf(env)?.contentAuthority();

export const hostSourcePoliciesOf = (env: Pick<IPortableHostEnv, 'ROOT_SOURCE_POLICIES'>): IRootSourcePolicies | undefined => env.ROOT_SOURCE_POLICIES;

export function hostContentSourcePolicyOf(env: IPortableHostEnv): Pick<IRootSourcePolicyPort, 'bind'> | undefined {
  const binding = hostContentAuthorityOf(env);
  if (!binding && env.PROJECT_MEMORY_AUTHORITY) {
    const memory = env.PROJECT_MEMORY_AUTHORITY;
    return { bind: (target, slot) => slot === 'content' ? memory.bindProjectMemory(target) : Promise.resolve(null) };
  }
  return binding ? { bind: (target, slot) => slot === 'content' ? binding.bindContent(target) : Promise.resolve(null) } : undefined;
}

export const hostPersonalAuthorityOf = (env: IPortableHostEnv): IRootPersonalAuthorityBinding | undefined => env.PERSONAL_MEMORY_AUTHORITY ?? hostPlatformInternalClientOf(env)?.personalAuthority();

export const hostProjectMemoryAuthorityOf = (env: IPortableHostEnv): IProjectMemoryAuthorityBinding | undefined => env.PROJECT_MEMORY_AUTHORITY ?? hostPlatformInternalClientOf(env)?.projectMemoryAuthority();

export function mediaAuthorityOf(env: IPortableHostEnv): IMediaHttpAuthorityBinding | undefined {
  if (env.MEDIA_AUTHORITY && !env.PROJECT_ID?.trim()) throw new ProjectConfigError('MEDIA_AUTHORITY requires the actual PROJECT_ID');
  return env.MEDIA_AUTHORITY ?? (env.PROJECT_ID?.trim() ? hostPlatformInternalClientOf(env)?.mediaAuthority() : undefined);
}

export const hostResourceReadAuthorityOf = (env: IPortableHostEnv, ctx?: IHostContext): IResourceReadAuthorityBinding | undefined => env.RESOURCE_READ_AUTHORITY ?? hostPlatformInternalClientOf(env)?.resourceReadAuthority(ctx);

export const hostPlatformAuthorityOf = (env: IPortableHostEnv): IRootPlatformAuthorityBinding | undefined => env.PLATFORM_CONTROL_AUTHORITY ?? hostPlatformInternalClientOf(env)?.platformAuthority();

export const hostPreviewAuthorityOf = (env: IPortableHostEnv, ctx?: IHostContext): IPreviewAuthorityBinding | undefined => env.PREVIEW_AUTHORITY ?? hostPlatformInternalClientOf(env)?.previewAuthority(ctx);

/** Enforces that protected editor callbacks carry a verified Root content source admission. */
export function assertContentSourceForCallback(pathname: string, content: IRootSourceAdmission | undefined): void {
  const isProtected = pathname === CONTENT_COMMAND_PATH
    || pathname === PROJECT_MEMORY_PATH
    || pathname === DOMAINS_PATH
    || pathname === SITE_ICON_COMMAND_PATH
    || hostMediaPath(pathname);
  if (isProtected && !content) throw new IdentityError('FORBIDDEN');
}

/** Shared event-local authority attachment for standalone host and dedicated project handlers. */
export async function assembleHostEventConfig<C extends IHostConfig>(
  request: Request,
  base: C,
  options: {
    readonly env: IPortableHostEnv;
    readonly ctx?: IHostContext;
    readonly identity: IStandaloneHostIdentity | null;
    readonly contentSource?: IRootSourceAdmission;
    readonly createMediaFetch?: TMediaFetchCreator<
      Promise<((request: Request) => Promise<Response>) | undefined> | ((request: Request) => Promise<Response>) | undefined
    >;
  },
): Promise<C> {
  const { env, ctx, identity, contentSource, createMediaFetch } = options;
  const projectId = base.projectId ?? HOST_PROJECT;
  const origin = new URL(request.url).origin;
  const preview = hostPreviewOf(request, projectId, identity, hostPreviewAuthorityOf(env, ctx), base.sessionSecret);
  const eventBase: C = {
    ...base,
    preview,
    resourceReadAuthority: hostResourceReadAuthorityOf(env, ctx),
    sourcePolicies: hostSourcePoliciesOf(env),
    contentSourcePolicy: hostContentSourcePolicyOf(env),
  };
  const contentAuthority = hostContentAuthorityOf(env);
  const contentCommands = identity ? hostContentThrough(projectId, origin, identity, contentAuthority, contentSource) : null;
  const siteIcon = identity ? hostSiteIconThrough(projectId, origin, identity, contentAuthority, contentSource) : null;
  const projectMemoryCommands = identity ? hostProjectMemoryThrough(projectId, identity, hostProjectMemoryAuthorityOf(env), contentSource) : null;
  const mediaAuthority = mediaAuthorityOf(env);
  const mediaFetch = mediaAuthority && createMediaFetch
    ? await createMediaFetch(projectId, origin, identity, mediaAuthority, base.sessionSecret, contentSource)
    : undefined;
  const clientIp = base.clientIp;
  return {
    ...eventBase,
    contentCommands,
    siteIcon,
    projectMemoryCommands,
    mediaFetch,
    ...(identity ? {
      identity,
      execution: hostExecutionOf(identity, eventBase, ctx),
      personalExecution: personalAttachmentOf(identity, projectId, hostPersonalAuthorityOf(env), ctx, clientIp),
      platformExecution: platformAttachmentOf(identity, projectId, hostPlatformAuthorityOf(env), ctx, clientIp),
    } : {}),
  };
}
