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
import type { IReconcileSummary } from './content/contentReconciler';
import { PLATFORM_INTERNAL_PREFIX } from '../bridges/internalProps';
import type { IMediaAuthorityProps, IOpenedPreviewProps, IPreviewInvocationProps, IResourceReadInvocationProps } from '../bridges/internalProps';

const json = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

export interface IPlatformInternalHandlers {
  readonly content?: {
    bindContent(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
    command(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<IHostContentReply>;
    siteIcon(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<IHostContentReply>;
    reconcile?(input: { readonly projectId?: string; readonly limit?: number }): Promise<IReconcileSummary>;
  };
  readonly projectMemory?: {
    bindProjectMemory(target: IExecutionTarget): Promise<IRootSourceAdmission | null>;
    command(projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission): Promise<{ readonly status: number; readonly body: unknown }>;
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
    bind(projectId: string, originalPass: string): Promise<TIdentityReply<IResourceReadInvocationProps>>;
    fetch(props: IResourceReadInvocationProps, request: Request): Promise<Response>;
  };
  readonly preview?: {
    issue(projectId: string, originalPass: string, previewToken: string, expiresAtMs: number): Promise<TIdentityReply<IPreviewResourceGrant>>;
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

  async handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(PLATFORM_INTERNAL_PREFIX + '/')) return null;
    const sub = url.pathname.slice(PLATFORM_INTERNAL_PREFIX.length);
    const denied = this.guard.check(request);
    if (denied) return denied;
    try {
      if (sub === '/media/bind') {
        if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST' } });
        if (!this.handlers.media) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        if (typeof input.projectId !== 'string') throw new IdentityError('INVALID_REQUEST');
        return json(200, await this.handlers.media.bind(input.projectId, input.source as IRootSourceAdmission));
      }
      if (sub.startsWith('/media/')) {
        if (!this.handlers.media) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const propsHeader = request.headers.get(INTERNAL_PROPS_HEADER);
        const props = propsHeader ? decodeInternalProps<IMediaAuthorityProps>(propsHeader) : undefined;
        if (propsHeader && !props) throw new IdentityError('INVALID_REQUEST');
        const clean = stripInternalHeaders(request);
        const mediaUrl = new URL(sub.slice('/media'.length) + url.search, url.origin);
        const hasBody = !['GET', 'HEAD'].includes(clean.method.toUpperCase()) && clean.body !== null;
        const init: RequestInit & { duplex?: 'half' } = {
          method: clean.method,
          headers: clean.headers,
          ...(hasBody ? { body: clean.body, duplex: 'half' as const } : {}),
        };
        const mediaReq = new Request(mediaUrl, init);
        return await this.handlers.media.fetch(mediaReq, props ?? undefined);
      }

      if (sub === '/resource-read/fetch') {
        if (!this.handlers.resourceRead) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const props = decodeInternalProps<IResourceReadInvocationProps>(request.headers.get(INTERNAL_PROPS_HEADER));
        if (!props) throw new IdentityError('INVALID_REQUEST');
        return await this.handlers.resourceRead.fetch(props, innerRequest(request));
      }
      if (sub === '/preview/fetch') {
        if (!this.handlers.preview) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const props = decodeInternalProps<IPreviewInvocationProps>(request.headers.get(INTERNAL_PROPS_HEADER));
        if (!props) throw new IdentityError('INVALID_REQUEST');
        return await this.handlers.preview.fetch(props, innerRequest(request));
      }
      if (sub === '/personal/invoke') {
        if (!this.handlers.personal) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const props = decodeInternalProps<IRootPersonalInvocationProps>(request.headers.get(INTERNAL_PROPS_HEADER));
        if (!props) throw new IdentityError('INVALID_REQUEST');
        return await this.handlers.personal.invoke(props, innerRequest(request));
      }
      if (sub === '/control/invoke') {
        if (!this.handlers.control) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const props = decodeInternalProps<IRootPlatformInvocationProps>(request.headers.get(INTERNAL_PROPS_HEADER));
        if (!props) throw new IdentityError('INVALID_REQUEST');
        return await this.handlers.control.invoke(props, innerRequest(request));
      }

      if (request.method !== 'POST') return json(405, { error: { code: 'INVALID_REQUEST' } });

      if (sub === '/content/bind') {
        if (!this.handlers.content) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, { admission: await this.handlers.content.bindContent(input.target as IExecutionTarget) });
      }
      if (sub === '/content/command') {
        if (!this.handlers.content) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request);
        if (typeof input.projectId !== 'string' || typeof input.body !== 'string' || (input.originalPass !== null && typeof input.originalPass !== 'string')) {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.handlers.content.command(input.projectId, input.originalPass, input.body, input.source as IRootSourceAdmission | undefined));
      }
      if (sub === '/content/site-icon') {
        if (!this.handlers.content) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 1024 * 1024);
        if (typeof input.projectId !== 'string' || typeof input.body !== 'string' || (input.originalPass !== null && typeof input.originalPass !== 'string')) {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.handlers.content.siteIcon(input.projectId, input.originalPass, input.body, input.source as IRootSourceAdmission | undefined));
      }
      if (sub === '/content/reconcile') {
        if (!this.handlers.content?.reconcile) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 16_384);
        if (input.projectId !== undefined && typeof input.projectId !== 'string'
          || input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit))) {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.handlers.content.reconcile({
          ...(typeof input.projectId === 'string' ? { projectId: input.projectId } : {}),
          ...(typeof input.limit === 'number' ? { limit: input.limit } : {}),
        }));
      }
      if (sub === '/project-memory/bind') {
        if (!this.handlers.projectMemory) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, { admission: await this.handlers.projectMemory.bindProjectMemory(input.target as IExecutionTarget) });
      }
      if (sub === '/project-memory/command') {
        if (!this.handlers.projectMemory) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 128 * 1024);
        if (typeof input.projectId !== 'string' || typeof input.body !== 'string' || (input.originalPass !== null && typeof input.originalPass !== 'string')) {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.handlers.projectMemory.command(input.projectId, input.originalPass, input.body, input.source as IRootSourceAdmission | undefined));
      }
      if (sub === '/personal/admit') {
        if (!this.handlers.personal) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, await this.handlers.personal.admit(input.target as IExecutionTarget));
      }
      if (sub === '/personal/check') {
        if (!this.handlers.personal) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, await this.handlers.personal.check(input.bound as IRootSourceAdmission));
      }
      if (sub === '/control/admit') {
        if (!this.handlers.control) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, await this.handlers.control.admit(input.target as IExecutionTarget));
      }
      if (sub === '/control/check') {
        if (!this.handlers.control) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        return json(200, await this.handlers.control.check(input.bound as IRootSourceAdmission));
      }
      if (sub === '/resource-read/bind') {
        if (!this.handlers.resourceRead) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        if (typeof input.projectId !== 'string' || typeof input.originalPass !== 'string') throw new IdentityError('INVALID_REQUEST');
        return json(200, await this.handlers.resourceRead.bind(input.projectId, input.originalPass));
      }
      if (sub === '/preview/issue') {
        if (!this.handlers.preview) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        if (typeof input.projectId !== 'string' || typeof input.originalPass !== 'string' || typeof input.previewToken !== 'string' || typeof input.expiresAtMs !== 'number') {
          throw new IdentityError('INVALID_REQUEST');
        }
        return json(200, await this.handlers.preview.issue(input.projectId, input.originalPass, input.previewToken, input.expiresAtMs));
      }
      if (sub === '/preview/open') {
        if (!this.handlers.preview) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const input = await jsonObject(request, 65_536);
        if (typeof input.projectId !== 'string' || typeof input.previewToken !== 'string') throw new IdentityError('INVALID_REQUEST');
        return json(200, await this.handlers.preview.open(input.projectId, input.previewToken, input.grant as IPreviewResourceGrant));
      }
      return null;
    } catch (error) {
      return identityFailureResponse(error);
    }
  }
}

export { IdentityReplies };
