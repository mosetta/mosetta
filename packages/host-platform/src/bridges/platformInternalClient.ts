import { IdentityError } from '@mosetta/identity';
import type { TIdentityErrorCode } from '@mosetta/identity';
import type { IExecutionTarget } from '@mosetta/server/factoryGate';
import type { IHostContext, IManagedStoreReadPort, IPreviewReadView, IPreviewResourceGrant } from '@mosetta/server/storeCapability';
import {
  INTERNAL_PROPS_HEADER,
  INTERNAL_SECRET_HEADER,
  INTERNAL_URL_HEADER,
  IdentityReplies,
  asFetch,
  encodeInternalProps,
  normalizeBaseUrl,
  normalizeInternalSecret,
} from '../internal/internalAuth';
import type { TIdentityReply, TInternalFetch } from '../internal/internalAuth';
import type { IContentAuthorityBinding, IHostContentReply } from './hostContent';
import type { IProjectMemoryAuthorityBinding } from './hostProjectMemory';
import type { IPreviewAuthorityBinding } from './hostPreview';
import type { IResourceReadAuthorityBinding } from './hostResourceStore';
import type { IRootPersonalAuthorityBinding, IRootPersonalInvocationProps } from './personalAuthorityPort';
import type { IRootPlatformAuthorityBinding, IRootPlatformInvocationProps } from './platformAuthorityPort';
import type { IRootSourceAdmission } from './sourcePolicyPort';
import { PLATFORM_INTERNAL_PREFIX } from './internalProps';
import type { IMediaAuthorityProps, IOpenedPreviewProps, IPreviewInvocationProps, IResourceReadInvocationProps } from './internalProps';

export interface IPlatformInternalClientConfig {
  readonly baseUrl: string;
  readonly secret: string;
  readonly fetch: TInternalFetch;
}

export interface IMediaHttpAuthorityBinding {
  fetch(request: Request): Promise<Response>;
  bindMedia(projectId: string, source: IRootSourceAdmission): Promise<{ fetch(request: Request): Promise<Response> }>;
}

interface ILocalProxyExports {
  ResourceReadInvocation?(options: { props: IResourceReadInvocationProps }): IManagedStoreReadPort;
  PreviewRead?(options: { props: IPreviewInvocationProps }): IPreviewReadView['reader'];
}

/**
 * Portable secret-authenticated HTTP client for /internal/platform/* authority endpoints.
 * Replaces all 7 Cloudflare WorkerEntrypoint RPC bindings with plain HTTP fetch.
 */
export class PlatformInternalClient {
  private readonly baseUrl: string;

  private readonly secret: string;

  private readonly send: (request: Request) => Promise<Response>;

  constructor(config: IPlatformInternalClientConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.secret = normalizeInternalSecret(config.secret);
    this.send = asFetch(config.fetch);
  }

  private parseJsonOrNull(text: string): unknown {
    if (!text) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      // fallback: non-JSON response body is treated as empty payload for error-code inspection
      return null;
    }
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const response = await this.send(new Request(this.baseUrl + PLATFORM_INTERNAL_PREFIX + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [INTERNAL_SECRET_HEADER]: this.secret,
      },
      body: JSON.stringify(body),
    }));
    const parsed = this.parseJsonOrNull(await response.text());
    if (!response.ok) {
      const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
      throw IdentityError.fromCode(typeof code === 'string' ? code : 'IDENTITY_UNAVAILABLE');
    }
    return parsed as T;
  }

  private async postReply<T>(path: string, body: unknown): Promise<TIdentityReply<T>> {
    try {
      const response = await this.send(new Request(this.baseUrl + PLATFORM_INTERNAL_PREFIX + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_SECRET_HEADER]: this.secret,
        },
        body: JSON.stringify(body),
      }));
      const parsed = this.parseJsonOrNull(await response.text());
      if (!response.ok) {
        const code = (parsed as { error?: { code?: unknown } } | null)?.error?.code;
        return { ok: false, code: typeof code === 'string' ? code as TIdentityErrorCode : 'IDENTITY_UNAVAILABLE' };
      }
      return parsed as TIdentityReply<T>;
    } catch {
      // safe: transport failures convert into an IDENTITY_UNAVAILABLE reply envelope
      return { ok: false, code: 'IDENTITY_UNAVAILABLE' };
    }
  }

  private async forwardWithProps(path: string, props: unknown, request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set(INTERNAL_SECRET_HEADER, this.secret);
    headers.set(INTERNAL_PROPS_HEADER, encodeInternalProps(props));
    headers.set(INTERNAL_URL_HEADER, request.url);
    const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase()) && request.body !== null;
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' as const } : {}),
    };
    return this.send(new Request(this.baseUrl + PLATFORM_INTERNAL_PREFIX + path, init));
  }

  contentAuthority(): IContentAuthorityBinding {
    return {
      bindContent: async (target: IExecutionTarget) => {
        const res = await this.postJson<{ readonly admission: IRootSourceAdmission | null }>('/content/bind', { target });
        return res.admission ?? null;
      },
      command: (...args: Parameters<IContentAuthorityBinding['command']>) => {
        const [projectId, originalPass, body, source] = args;
        return this.postJson<IHostContentReply>('/content/command', { projectId, originalPass, body, ...(source ? { source } : {}) });
      },
      siteIcon: (...args: [projectId: string, originalPass: string | null, body: string, source?: IRootSourceAdmission]) => {
        const [projectId, originalPass, body, source] = args;
        return this.postJson<IHostContentReply>('/content/site-icon', { projectId, originalPass, body, ...(source ? { source } : {}) });
      },
    };
  }

  projectMemoryAuthority(): IProjectMemoryAuthorityBinding {
    return {
      bindProjectMemory: async (target: IExecutionTarget) => {
        const res = await this.postJson<{ readonly admission: IRootSourceAdmission | null }>('/project-memory/bind', { target });
        return res.admission ?? null;
      },
      projectMemory: (...args: Parameters<IProjectMemoryAuthorityBinding['projectMemory']>) => {
        const [projectId, originalPass, body, source] = args;
        return this.postJson<{ readonly status: number; readonly body: unknown }>('/project-memory/command', { projectId, originalPass, body, ...(source ? { source } : {}) });
      },
    };
  }

  personalAuthority(): IRootPersonalAuthorityBinding {
    return {
      admit: (target: IExecutionTarget) => this.postReply<IRootSourceAdmission | null>('/personal/admit', { target }),
      check: (bound: IRootSourceAdmission) => this.postReply<IRootSourceAdmission>('/personal/check', { bound }),
      invoke: (props: IRootPersonalInvocationProps, request: Request) => this.forwardWithProps('/personal/invoke', props, request),
    };
  }

  platformAuthority(): IRootPlatformAuthorityBinding {
    return {
      admit: (target: IExecutionTarget) => this.postReply<IRootSourceAdmission | null>('/control/admit', { target }),
      check: (bound: IRootSourceAdmission) => this.postReply<IRootSourceAdmission>('/control/check', { bound }),
      invoke: (props: IRootPlatformInvocationProps, request: Request) => this.forwardWithProps('/control/invoke', props, request),
    };
  }

  fetchResourceRead(props: IResourceReadInvocationProps, request: Request): Promise<Response> {
    return this.forwardWithProps('/resource-read/fetch', props, request);
  }

  resourceReadAuthority(ctx?: IHostContext): IResourceReadAuthorityBinding {
    return {
      bindStore: async (projectId, originalPass, listTrace): Promise<IManagedStoreReadPort> => {
        const props = IdentityReplies.value(await this.postReply<IResourceReadInvocationProps>('/resource-read/bind', { projectId, originalPass, listTrace }));
        const local = (ctx?.exports as ILocalProxyExports | undefined)?.ResourceReadInvocation;
        if (typeof local === 'function') return local({ props });
        return { fetch: (request: Request) => this.fetchResourceRead(props, request) };
      },
    };
  }

  fetchPreview(props: IPreviewInvocationProps, request: Request): Promise<Response> {
    return this.forwardWithProps('/preview/fetch', props, request);
  }

  previewAuthority(ctx?: IHostContext): IPreviewAuthorityBinding {
    return {
      issue: (...args: Parameters<IPreviewAuthorityBinding['issue']>) => {
        const [projectId, originalPass, previewToken, expiresAtMs] = args;
        return this.postReply<IPreviewResourceGrant>('/preview/issue', { projectId, originalPass, previewToken, expiresAtMs });
      },
      open: async (projectId: string, previewToken: string, grant: IPreviewResourceGrant): Promise<TIdentityReply<IPreviewReadView>> => {
        const reply = await this.postReply<IOpenedPreviewProps>('/preview/open', { projectId, previewToken, grant });
        if (!reply.ok) return reply;
        const local = (ctx?.exports as ILocalProxyExports | undefined)?.PreviewRead;
        const reader = typeof local === 'function'
          ? local({ props: reply.value.props })
          : { fetch: (request: Request) => this.fetchPreview(reply.value.props, request) };
        return { ok: true, value: { reader, isolationKey: reply.value.isolationKey } };
      },
    };
  }

  private forwardMedia(request: Request, props?: IMediaAuthorityProps): Promise<Response> {
    const incoming = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set(INTERNAL_SECRET_HEADER, this.secret);
    if (props) headers.set(INTERNAL_PROPS_HEADER, encodeInternalProps(props));
    const hasBody = !['GET', 'HEAD'].includes(request.method.toUpperCase()) && request.body !== null;
    const init: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers,
      ...(hasBody ? { body: request.body, duplex: 'half' as const } : {}),
    };
    return this.send(new Request(this.baseUrl + PLATFORM_INTERNAL_PREFIX + '/media' + incoming.pathname + incoming.search, init));
  }

  mediaAuthority(): IMediaHttpAuthorityBinding {
    return {
      fetch: (request: Request) => this.forwardMedia(request),
      bindMedia: async (projectId: string, source: IRootSourceAdmission) => {
        const bound = IdentityReplies.value(await this.postReply<IMediaAuthorityProps>('/media/bind', { projectId, source }));
        return { fetch: (request: Request) => this.forwardMedia(request, bound) };
      },
    };
  }
}
