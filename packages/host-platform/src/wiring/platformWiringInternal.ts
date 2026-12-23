import { CONTENT_COMMAND_PATH, PROJECT_MEMORY_PATH } from '@mosetta/content';
import { runSystemPageRequest } from '../authorities/content/operatorWorkbench';
import { SITE_ICON_COMMAND_PATH } from '@mosetta/content/siteIconMutations';
import { IdentityError } from '@mosetta/identity';
import type { FactoryGate } from '@mosetta/server/factoryGate';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import { runOperatorMigrationRequest } from '../authorities/content/operatorMigration';
import type { IProjectPurgeConfig } from '../gc/projectPurge';
import { runOperatorGcRequest } from '../gc/gcRunner';
import type { personalPlatformRuntimeOf } from '../authorities/personal/personalPlatform';
import { PlatformInternalHttp } from '../authorities/platformInternalHttp';
import { issuePreview, openPreview, previewFetch } from '../authorities/previewAuthority';
import type { IRootPreviewConfig, IRootPreviewReadConfig } from '../authorities/previewAuthority';
import { captureResourceRead, resourceReadFetch } from '../authorities/resourceReadRuntime';
import type { IRootResourceRuntimeConfig } from '../authorities/resourceRuntime';
import type { IProjectAuthorizationBinding } from '../authorization/projectAuthorization';
import { PROJECT_AUTHORIZATION_PREFIX, ProjectAuthorizationHttp } from '../authorization/projectAuthorizationHttp';
import { PLATFORM_INTERNAL_PREFIX } from '../bridges/internalProps';
import type { IMediaAuthorityProps } from '../bridges/internalProps';
import type { IRootPersonalInvocationProps } from '../bridges/personalAuthorityPort';
import type { IRootPlatformAuthorityBinding } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission, IRootSourcePolicyPort } from '../bridges/sourcePolicyPort';
import { platformAuthorityFetch } from '../host/platformExecution';
import { INTERNAL_SECRET_HEADER, IdentityReplies, identityFailureResponse } from '../internal/internalAuth';

/** Bounded LRU pool of FactoryGate instances for shared platform hosts. */
export class PlatformRunnerPool {
  private readonly runners = new Map<string, FactoryGate>();

  constructor(private readonly max = 64) {}

  get(key: string, make: () => FactoryGate): FactoryGate {
    let runner = this.runners.get(key);
    if (runner) {
      this.runners.delete(key);
    } else {
      runner = make();
      if (this.runners.size >= this.max) this.runners.delete(this.runners.keys().next().value!);
    }
    this.runners.set(key, runner);
    return runner;
  }
}

export interface IPlatformInternalHttpOptions {
  readonly internalSecret: string | undefined;
  readonly contentSourcePolicy: () => IRootSourcePolicyPort | undefined;
  readonly contentFor: (projectId: string, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly siteIconFor: (projectId: string, source?: IRootSourceAdmission) => { handle(request: Request): Promise<Response> };
  readonly projectMemoryFor: (projectId: string, source: IRootSourceAdmission) => { fetch(request: Request): Promise<Response> };
  readonly personalPlatformRuntime: () => ReturnType<typeof personalPlatformRuntimeOf>;
  readonly personalMemoryFetch: (request: Request, props: IRootPersonalInvocationProps, runtime: NonNullable<ReturnType<typeof personalPlatformRuntimeOf>>) => Promise<Response>;
  readonly controlAuthority: () => IRootPlatformAuthorityBinding | undefined;
  readonly resourceReadConfig: () => IRootResourceRuntimeConfig;
  readonly previewConfig: () => IRootPreviewConfig;
  readonly previewReadConfig: () => IRootPreviewReadConfig;
  readonly contentFetch: () => typeof fetch;
  readonly bindMedia: (projectId: string, source: IRootSourceAdmission) => Promise<IMediaAuthorityProps>;
  readonly serveMedia: (request: Request, props?: IMediaAuthorityProps) => Promise<Response>;
  readonly onError?: (error: unknown) => Response;
}

interface IInternalCommandSpec {
  readonly url: string;
  readonly maxBodyBytes: number;
  readonly projectId: string;
  readonly originalPass: string | null;
  readonly body: string;
  readonly dispatch: (request: Request) => Promise<Response>;
  readonly fail: (error: unknown) => Response;
}

async function runInternalJsonCommand(spec: IInternalCommandSpec): Promise<{ readonly status: number; readonly body: unknown }> {
  try {
    if (!spec.projectId || spec.projectId.length > 512 || spec.body.length > spec.maxBodyBytes) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const req = new Request(spec.url, {
      method: 'POST',
      body: spec.body,
      headers: spec.originalPass === null ? {} : { authorization: 'Bearer ' + spec.originalPass },
    });
    const res = await spec.dispatch(req);
    return { status: res.status, body: await res.json() as unknown };
  } catch (error) {
    // safe: internal command HTTP envelope captures errors into a structured { status, body } reply
    const res = spec.fail(error);
    return { status: res.status, body: await res.json() as unknown };
  }
}

function buildContentAndMemoryHandlers(options: IPlatformInternalHttpOptions, fail: (error: unknown) => Response): Pick<
  ConstructorParameters<typeof PlatformInternalHttp>[0],
  'content' | 'projectMemory'
> {
  return {
    content: {
      bindContent: (target) => options.contentSourcePolicy()?.bind(target, 'content') ?? Promise.resolve(null),
      command: (...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]) => {
        const [projectId, originalPass, body, source] = args;
        return runInternalJsonCommand({
          url: 'https://content.internal.invalid' + CONTENT_COMMAND_PATH,
          maxBodyBytes: 16 * 1024 * 1024,
          projectId,
          originalPass,
          body,
          dispatch: (req) => options.contentFor(projectId, source).handle(req),
          fail,
        });
      },
      siteIcon: (...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]) => {
        const [projectId, originalPass, body, source] = args;
        return runInternalJsonCommand({
          url: 'https://content.internal.invalid' + SITE_ICON_COMMAND_PATH,
          maxBodyBytes: 450_000,
          projectId,
          originalPass,
          body,
          dispatch: (req) => options.siteIconFor(projectId, source).handle(req),
          fail,
        });
      },
    },
    projectMemory: {
      bindProjectMemory: (target) => options.contentSourcePolicy()?.bind(target, 'content') ?? Promise.resolve(null),
      command: (...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]) => {
        const [projectId, originalPass, body, source] = args;
        return runInternalJsonCommand({
          url: 'https://project-memory.internal.invalid' + PROJECT_MEMORY_PATH,
          maxBodyBytes: 64 * 1024,
          projectId,
          originalPass,
          body,
          dispatch: (req) => {
            if (!source) throw new IdentityError('FORBIDDEN');
            return options.projectMemoryFor(projectId, source).fetch(req);
          },
          fail,
        });
      },
    },
  };
}

function buildPersonalAndControlHandlers(options: IPlatformInternalHttpOptions, fail: (error: unknown) => Response): Pick<
  ConstructorParameters<typeof PlatformInternalHttp>[0],
  'personal' | 'control'
> {
  return {
    personal: {
      admit: (target) => IdentityReplies.capture(async () => {
        const runtime = options.personalPlatformRuntime();
        return runtime ? runtime.policies().bind(target, 'personal') : null;
      }),
      check: (bound) => IdentityReplies.capture(async () => {
        const runtime = options.personalPlatformRuntime();
        if (!runtime || bound.slot !== 'personal') throw new IdentityError('FORBIDDEN');
        await runtime.policies().check(bound);
        return bound;
      }),
      invoke: async (props, request) => {
        try {
          const runtime = options.personalPlatformRuntime();
          if (!runtime) throw new IdentityError('IDENTITY_UNAVAILABLE');
          return await options.personalMemoryFetch(request, props, runtime);
        } catch (error) {
          // safe: internal HTTP boundary translates invocation failures into sanitized error responses
          return fail(error);
        }
      },
    },
    control: {
      admit: (target) => IdentityReplies.capture(async () => {
        const authority = options.controlAuthority();
        return authority ? IdentityReplies.value(await authority.admit(target)) : null;
      }),
      check: (bound) => IdentityReplies.capture(async () => {
        const authority = options.controlAuthority();
        if (!authority) throw new IdentityError('IDENTITY_UNAVAILABLE');
        return IdentityReplies.value(await authority.check(bound));
      }),
      invoke: async (props, request) => {
        try {
          return await platformAuthorityFetch(request, options.controlAuthority(), props);
        } catch (error) {
          // safe: internal HTTP boundary translates control failures into sanitized error responses
          return fail(error);
        }
      },
    },
  };
}

function buildReadPreviewAndMediaHandlers(options: IPlatformInternalHttpOptions, fail: (error: unknown) => Response): Pick<
  ConstructorParameters<typeof PlatformInternalHttp>[0],
  'resourceRead' | 'preview' | 'media'
> {
  return {
    resourceRead: {
      bind: (projectId, originalPass, trace) => IdentityReplies.capture(() => captureResourceRead(options.resourceReadConfig(), projectId, originalPass, trace)),
      fetch: async (props, request) => {
        try {
          return await resourceReadFetch(options.resourceReadConfig(), props, request, options.contentFetch());
        } catch (error) {
          // safe: internal HTTP boundary translates read failures into sanitized error responses
          return fail(error);
        }
      },
    },
    preview: {
      issue: (...args: [projectId: string, pass: string, selected: string, expires: number]) => {
        const [projectId, pass, selected, expires] = args;
        return IdentityReplies.capture(() => issuePreview(options.previewConfig(), projectId, pass, selected, expires));
      },
      open: (projectId, selected, grant) => IdentityReplies.capture(() => openPreview(options.previewReadConfig(), projectId, selected, grant)),
      fetch: async (props, request) => {
        try {
          return await previewFetch(options.previewReadConfig(), props, request, options.contentFetch());
        } catch (error) {
          // safe: preview read boundary maps FORBIDDEN to 404 and other errors via sanitized failure reply
          return error instanceof IdentityError && error.code === 'FORBIDDEN' ? new Response(null, { status: 404 }) : fail(error);
        }
      },
    },
    media: {
      bind: (projectId, source) => IdentityReplies.capture(() => options.bindMedia(projectId, source)),
      fetch: (request, props) => options.serveMedia(request, props),
    },
  };
}

/** Portable builder for the `/internal/platform/*` HTTP server across CF and VPS. */
export function createPlatformInternalHttp(options: IPlatformInternalHttpOptions): PlatformInternalHttp {
  const fail = options.onError ?? identityFailureResponse;
  return new PlatformInternalHttp({
    ...buildContentAndMemoryHandlers(options, fail),
    ...buildPersonalAndControlHandlers(options, fail),
    ...buildReadPreviewAndMediaHandlers(options, fail),
  }, options.internalSecret);
}

interface IInternalRouteOptions extends IProjectPurgeConfig {
  readonly internalSecret: string | undefined;
  readonly projectAuthorizationSource: () => IProjectAuthorizationBinding;
  readonly previewReadConfig: () => IRootPreviewReadConfig;
  readonly contentFetch: () => typeof fetch;
  readonly internalHttp: () => PlatformInternalHttp;
  readonly secrets?: () => ProjectSecrets | null;
  readonly internalDatabase?: (projectId: string) => IDatabaseRpc | null;
  readonly internalMigrations?: Parameters<IDatabaseRpc['migrate']>[0];
}

async function handleOperatorInternalPost(
  pathname: string,
  request: Request,
  options: IInternalRouteOptions,
): Promise<Response | null> {
  const isRebuild = pathname === PLATFORM_INTERNAL_PREFIX + '/content/rebuild-manifests';
  const isMigrate = pathname === PLATFORM_INTERNAL_PREFIX + '/operator/migrate';
  const isSystemPages = pathname === PLATFORM_INTERNAL_PREFIX + '/operator/system-pages';
  const isGc = pathname === PLATFORM_INTERNAL_PREFIX + '/operator/gc';
  if (!isRebuild && !isMigrate && !isSystemPages && !isGc) return null;
  const secret = options.internalSecret;
  if (!secret || request.headers.get(INTERNAL_SECRET_HEADER) !== secret) return new Response(null, { status: 403 });
  const { database, providers, secrets: configSecrets } = options.previewReadConfig();
  if (isSystemPages) return runSystemPageRequest({ request, database, providers, fetch: options.contentFetch() });
  if (isGc) return runOperatorGcRequest({ purge: options, request, database, providers, contentOnly: true, contentFetch: options.contentFetch() });
  return runOperatorMigrationRequest({
    request,
    isRebuild,
    database,
    providers,
    contentFetch: options.contentFetch(),
    secrets: options.secrets?.() ?? configSecrets ?? null,
    internalDatabase: options.internalDatabase,
    internalMigrations: options.internalMigrations,
  });
}

/** Handles `/internal/authorization/*`, `/internal/platform/content/rebuild-manifests`, `/internal/platform/operator/*`, and `/internal/platform/*`. */
export async function handlePlatformInternalRoutes(request: Request, options: IInternalRouteOptions): Promise<Response | null> {
  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith(PROJECT_AUTHORIZATION_PREFIX + '/')) {
    const handled = await new ProjectAuthorizationHttp(options.projectAuthorizationSource(), options.internalSecret).handle(request);
    if (handled) return handled;
  }
  if (request.method === 'POST') {
    const op = await handleOperatorInternalPost(pathname, request, options);
    if (op) return op;
  }
  if (pathname.startsWith(PLATFORM_INTERNAL_PREFIX + '/')) {
    const handled = await options.internalHttp().handle(request);
    if (handled) return handled;
  }
  return null;
}
