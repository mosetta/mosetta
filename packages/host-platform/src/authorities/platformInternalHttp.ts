import { IdentityBodies, IdentityError } from '@mosetta/identity';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import {
  INTERNAL_PROPS_HEADER,
  INTERNAL_URL_HEADER,
  IdentityReplies,
  InternalSecretGuard,
  decodeInternalProps,
  identityFailureResponse,
  stripInternalHeaders,
} from '../internal/internalAuth';
import type { TIdentityReply } from '../internal/internalAuth';
import type { IHostContentReply } from '../bridges/hostContent';
import type { IRootPersonalInvocationProps } from '../bridges/personalAuthorityPort';
import type { IRootPlatformInvocationProps } from '../bridges/platformAuthorityPort';
import type { IRootSourceAdmission } from '../bridges/sourcePolicyPort';
import { PLATFORM_INTERNAL_PREFIX } from '../bridges/internalProps';
import { listTraceOf } from './resourceReadTiming';
import type { IListTrace, IMediaAuthorityProps, IOpenedPreviewProps, IPreviewInvocationProps, IResourceReadInvocationProps } from '../bridges/internalProps';

const json = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

export interface IPlatformInternalHandlers {
  readonly content?: {
    bindContent(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
    command(...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]): Promise<IHostContentReply>;
    siteIcon(...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]): Promise<IHostContentReply>;
  };
  readonly projectMemory?: {
    bindProjectMemory(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
    command(...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]): Promise<{ readonly status: number; readonly body: unknown }>;
  };
  readonly personal?: {
    admit(target: IExecutionTarget): Promise<TIdentityReply<IRootSourceAdmission | null>>;
    check(bound: IRootSourceAdmission): Promise<TIdentityReply<IRootSourceAdmission>>;
    invoke(props: IRootPersonalInvocationProps, request: Request): Promise<Response>;
  };
  readonly control?: {
    admit(target: IExecutionTarget): Promise<TIdentityReply<IRootSourceAdmission | null>>;
    check(bound: IRootSourceAdmission): Promise<TIdentityReply<IRootSourceAdmission>>;
    invoke(props: IRootPlatformInvocationProps, request: Request): Promise<Response>;
  };
  readonly resourceRead?: {
    bind(projectId: string, originalPass: string, listTrace?: IListTrace): Promise<TIdentityReply<IResourceReadInvocationProps>>;
    fetch(props: IResourceReadInvocationProps, request: Request): Promise<Response>;
  };
  readonly preview?: {
    issue(...args: [projectId: string, originalPass: string, previewToken: string, expiresAtMs: number]): Promise<TIdentityReply<IPreviewResourceGrant>>;
    open(projectId: string, previewToken: string, grant: IPreviewResourceGrant): Promise<TIdentityReply<IOpenedPreviewProps>>;
    fetch(props: IPreviewInvocationProps, request: Request): Promise<Response>;
  };
  readonly media?: {
    bind(projectId: string, source: IRootSourceAdmission): Promise<TIdentityReply<IMediaAuthorityProps>>;
    fetch(request: Request, props?: IMediaAuthorityProps): Promise<Response>;
  };
}

function innerRequest(request: Request): Request {
  const originalUrl = request.headers.get(INTERNAL_URL_HEADER);
  if (!originalUrl) throw new IdentityError('INVALID_REQUEST');
  const clean = stripInternalHeaders(request);
  const hasBody = !['GET', 'HEAD'].includes(clean.method.toUpperCase()) && clean.body !== null;
  const init: RequestInit & { duplex?: 'half' } = {
    method: clean.method,
    headers: clean.headers,
    ...(hasBody ? { body: clean.body, duplex: 'half' as const } : {}),
  };
  return new Request(originalUrl, init);
}

async function jsonObject(request: Request, limit = 16 * 1024 * 1024 + 65_536): Promise<Record<string, unknown>> {
  const body = await IdentityBodies.json(request, limit);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new IdentityError('INVALID_REQUEST');
  return body as Record<string, unknown>;
}

function requireHandler<T>(handler: T | undefined): T {
  if (!handler) throw new IdentityError('IDENTITY_UNAVAILABLE');
  return handler;
}

function requireProps<T>(request: Request): T {
  const props = decodeInternalProps<T>(request.headers.get(INTERNAL_PROPS_HEADER));
  if (!props) throw new IdentityError('INVALID_REQUEST');
  return props;
}

function requireCommandFields(input: Record<string, unknown>): { readonly projectId: string; readonly originalPass: string | null; readonly body: string; readonly source?: IRootSourceAdmission } {
  if (typeof input.projectId !== 'string' || typeof input.body !== 'string' || (input.originalPass !== null && typeof input.originalPass !== 'string')) {
    throw new IdentityError('INVALID_REQUEST');
  }
  return { projectId: input.projectId, originalPass: input.originalPass, body: input.body, source: input.source as IRootSourceAdmission | undefined };
}

/**
 * Unified secret-authenticated /internal/platform/* HTTP server for all Root authorities.
 * Works identically on Cloudflare Workers (plain HTTP Service Binding), VPS+workerd, and Lambda.
 */
export class PlatformInternalHttp {
  private readonly guard: InternalSecretGuard;

  constructor(
    private readonly handlers: IPlatformInternalHandlers,
    internalSecret: string | undefined,
  ) {
    this.guard = new InternalSecretGuard(internalSecret);
  }

  private async handleMediaAndFetchRoutes(sub: string, url: URL, request: Request): Promise<Response | null> {
    if (sub === '/media/bind') {
      if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST' } });
      const media = requireHandler(this.handlers.media);
      const input = await jsonObject(request, 65_536);
      if (typeof input.projectId !== 'string') throw new IdentityError('INVALID_REQUEST');
      return json(200, await media.bind(input.projectId, input.source as IRootSourceAdmission));
    }
    if (sub.startsWith('/media/')) {
      const media = requireHandler(this.handlers.media);
      const propsHeader = request.headers.get(INTERNAL_PROPS_HEADER);
      const props = propsHeader ? decodeInternalProps<IMediaAuthorityProps>(propsHeader) : undefined;
      if (propsHeader && !props) throw new IdentityError('INVALID_REQUEST');
      const clean = stripInternalHeaders(request);
      const hasBody = !['GET', 'HEAD'].includes(clean.method.toUpperCase()) && clean.body !== null;
      const mediaReq = new Request(new URL(sub.slice('/media'.length) + url.search, url.origin), {
        method: clean.method, headers: clean.headers, ...(hasBody ? { body: clean.body, duplex: 'half' as const } : {}),
      });
      return await media.fetch(mediaReq, props ?? undefined);
    }
    if (sub === '/resource-read/fetch') return await requireHandler(this.handlers.resourceRead).fetch(requireProps(request), innerRequest(request));
    if (sub === '/preview/fetch') return await requireHandler(this.handlers.preview).fetch(requireProps(request), innerRequest(request));
    if (sub === '/personal/invoke') return await requireHandler(this.handlers.personal).invoke(requireProps(request), innerRequest(request));
    if (sub === '/control/invoke') return await requireHandler(this.handlers.control).invoke(requireProps(request), innerRequest(request));
    return null;
  }

  private async handleContentAndMemoryRoutes(sub: string, request: Request): Promise<Response | null> {
    if (sub === '/content/bind') {
      const input = await jsonObject(request, 65_536);
      return json(200, { admission: await requireHandler(this.handlers.content).bindContent(input.target as IExecutionTarget) });
    }
    if (sub === '/content/command') {
      const fields = requireCommandFields(await jsonObject(request));
      return json(200, await requireHandler(this.handlers.content).command(fields.projectId, fields.originalPass, fields.body, fields.source));
    }
    if (sub === '/content/site-icon') {
      const fields = requireCommandFields(await jsonObject(request, 1024 * 1024));
      return json(200, await requireHandler(this.handlers.content).siteIcon(fields.projectId, fields.originalPass, fields.body, fields.source));
    }
    if (sub === '/project-memory/bind') {
      const input = await jsonObject(request, 65_536);
      return json(200, { admission: await requireHandler(this.handlers.projectMemory).bindProjectMemory(input.target as IExecutionTarget) });
    }
    if (sub === '/project-memory/command') {
      const fields = requireCommandFields(await jsonObject(request, 128 * 1024));
      return json(200, await requireHandler(this.handlers.projectMemory).command(fields.projectId, fields.originalPass, fields.body, fields.source));
    }
    return null;
  }

  private async handlePreviewAndResourceBindRoutes(sub: string, request: Request): Promise<Response | null> {
    if (sub === '/resource-read/bind') {
      const input = await jsonObject(request, 65_536);
      if (typeof input.projectId !== 'string' || typeof input.originalPass !== 'string') throw new IdentityError('INVALID_REQUEST');
      return json(200, await requireHandler(this.handlers.resourceRead).bind(input.projectId, input.originalPass, listTraceOf(input.listTrace)));
    }
    if (sub === '/preview/issue') {
      const input = await jsonObject(request, 65_536);
      if (typeof input.projectId !== 'string' || typeof input.originalPass !== 'string' || typeof input.previewToken !== 'string' || typeof input.expiresAtMs !== 'number') {
        throw new IdentityError('INVALID_REQUEST');
      }
      return json(200, await requireHandler(this.handlers.preview).issue(input.projectId, input.originalPass, input.previewToken, input.expiresAtMs));
    }
    if (sub === '/preview/open') {
      const input = await jsonObject(request, 65_536);
      if (typeof input.projectId !== 'string' || typeof input.previewToken !== 'string') throw new IdentityError('INVALID_REQUEST');
      return json(200, await requireHandler(this.handlers.preview).open(input.projectId, input.previewToken, input.grant as IPreviewResourceGrant));
    }
    return null;
  }

  private async handleControlAndPreviewRoutes(sub: string, request: Request): Promise<Response | null> {
    if (sub === '/personal/admit') return json(200, await requireHandler(this.handlers.personal).admit((await jsonObject(request, 65_536)).target as IExecutionTarget));
    if (sub === '/personal/check') return json(200, await requireHandler(this.handlers.personal).check((await jsonObject(request, 65_536)).bound as IRootSourceAdmission));
    if (sub === '/control/admit') return json(200, await requireHandler(this.handlers.control).admit((await jsonObject(request, 65_536)).target as IExecutionTarget));
    if (sub === '/control/check') return json(200, await requireHandler(this.handlers.control).check((await jsonObject(request, 65_536)).bound as IRootSourceAdmission));
    return this.handlePreviewAndResourceBindRoutes(sub, request);
  }

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PLATFORM_INTERNAL_PREFIX + '/')) return null;
    const sub = url.pathname.slice(PLATFORM_INTERNAL_PREFIX.length);
    const denied = this.guard.check(request);
    if (denied) return denied;
    try {
      const direct = await this.handleMediaAndFetchRoutes(sub, url, request);
      if (direct !== null) return direct;
      if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST' } });
      const contentOrMemory = await this.handleContentAndMemoryRoutes(sub, request);
      if (contentOrMemory !== null) return contentOrMemory;
      return await this.handleControlAndPreviewRoutes(sub, request);
    } catch (error) {
      // safe: internal HTTP exceptions are mapped to structured identity failure responses
      return identityFailureResponse(error);
    }
  }
}

export { IdentityReplies };
