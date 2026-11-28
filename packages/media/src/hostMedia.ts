import { parseMediaReference } from '@mosetta/content/media';
import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import { hostMediaPath } from '@mosetta/host-platform/host';
import { cookieValues, verifyViewGrant } from '@mosetta/host-platform/tokens';
import { IdentityError } from '@mosetta/identity';
import { MEDIA_BRIDGE_PATH, MEDIA_NO_STORE_HEADERS } from './mediaPaths';

export { hostMediaPath };

export interface IMediaAuthorityBinding {
  fetch(request: Request): Promise<Response>;
}

export interface IMediaAuthorityFactory extends IMediaAuthorityBinding {
  bindMedia(projectId: string, source: IRootSourceAdmission): Promise<IMediaAuthorityBinding>;
}

export interface IHostMediaIdentity {
  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}

export interface IHostMediaBridgeOptions {
  readonly projectId: string;
  readonly origin: string;
  readonly identity: IHostMediaIdentity | null;
  readonly binding: IMediaAuthorityBinding;
  readonly previewSecret: string | null;
  readonly source?: IRootSourceAdmission;
}

export type THostMediaThroughArgs = [
  projectId: string,
  origin: string,
  identity: IHostMediaIdentity | null,
  binding: IMediaAuthorityBinding,
  previewSecret: string | null,
  source?: IRootSourceAdmission,
];

/** Private metadata probe; the public host never routes this operation into Root. */
export const HOST_MEDIA_AVAILABILITY_PATH = '/__mosetta__/media/availability';

const MAX_PREVIEW_COOKIE_CHECKS = 32;
const PREVIEW_COOKIE_PREFIX = 'mosetta-preview.';

function collectPreviewCookieNames(request: Request): readonly string[] {
  const names = new Set<string>();
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const name = part.trim().split('=')[0];
    if (name.startsWith(PREVIEW_COOKIE_PREFIX)) {
      names.add(name);
    }
  }
  return [...names];
}

async function extractSharedMediaGrants(request: Request, secret: string | null): Promise<readonly string[]> {
  if (!secret) return [];
  const host = new URL(request.url).hostname;
  const grants = new Set<string>();
  let checked = 0;
  for (const name of collectPreviewCookieNames(request)) {
    for (const token of cookieValues(request, name)) {
      if (++checked > MAX_PREVIEW_COOKIE_CHECKS) return [...grants];
      const verified = await verifyViewGrant(token, host, secret);
      const grant = verified?.grant as { readonly mediaGrant?: unknown } | undefined;
      if (verified && typeof grant?.mediaGrant === 'string') {
        grants.add(grant.mediaGrant);
      }
    }
  }
  return [...grants];
}

/**
 * Fixed private media bridge for standalone hosts; public references avoid identity
 * and technical-cookie verification before falling back to preview grants or identity.
 */
export class HostMediaBridge {
  readonly #options: IHostMediaBridgeOptions;

  constructor(options: IHostMediaBridgeOptions) {
    if (!options.projectId) {
      throw new IdentityError('INVALID_CONFIG');
    }
    this.#options = options;
  }

  handler(): (request: Request) => Promise<Response> {
    return (request: Request): Promise<Response> => this.handle(request);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!hostMediaPath(url.pathname)) {
      throw new IdentityError('INVALID_REQUEST');
    }
    const isRead = parseMediaReference(url.pathname) !== null;
    url.pathname = MEDIA_BRIDGE_PATH + encodeURIComponent(this.#options.projectId) + url.pathname;
    const target = new Request(new URL(url.pathname + url.search, this.#options.origin), request);
    const port = await this.#resolvePort();
    if (isRead) {
      const readResponse = await this.#tryUnauthenticatedRead(request, target, port);
      if (readResponse) return readResponse;
    }
    if (!this.#options.identity) {
      const headers = new Headers(target.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      return port.fetch(new Request(target, { headers }));
    }
    return this.#options.identity.forward(target, (forwarded) => port.fetch(forwarded));
  }

  async #resolvePort(): Promise<IMediaAuthorityBinding> {
    if (!this.#options.source) return this.#options.binding;
    const factory = this.#options.binding as Partial<IMediaAuthorityFactory>;
    if (!factory.bindMedia) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    return factory.bindMedia(this.#options.projectId, this.#options.source);
  }

  async #tryUnauthenticatedRead(
    request: Request,
    target: Request,
    port: IMediaAuthorityBinding,
  ): Promise<Response | null> {
    const headers = new Headers();
    const range = request.headers.get('range');
    if (range !== null) headers.set('range', range);
    const response = await port.fetch(new Request(target, { headers }));
    if (response.status !== 401) return response;
    await response.body?.cancel();
    for (const grant of await extractSharedMediaGrants(request, this.#options.previewSecret)) {
      const addressed = new URL(target.url);
      addressed.searchParams.set('mediaGrant', grant);
      const shared = await port.fetch(new Request(addressed, { method: request.method, headers }));
      if (shared.status !== 401) return shared;
      await shared.body?.cancel();
    }
    if (!this.#options.identity) {
      return Response.json({ error: { code: 'INVALID_PASS' } }, { status: 401, headers: MEDIA_NO_STORE_HEADERS });
    }
    return null;
  }

  static async available(
    projectId: string,
    origin: string,
    binding: IMediaAuthorityBinding,
  ): Promise<boolean> {
    try {
      const url = new URL(
        MEDIA_BRIDGE_PATH + encodeURIComponent(projectId) + HOST_MEDIA_AVAILABILITY_PATH,
        origin,
      );
      const response = await binding.fetch(new Request(url, { method: 'GET', redirect: 'manual' }));
      await response.body?.cancel();
      return response.status === 204;
    } catch {
      // fallback: host availability probe fails closed on bridge or transport errors
      return false;
    }
  }
}

/** @deprecated Use `new HostMediaBridge(options).handler()` instead. */
export function hostMediaThrough(...args: THostMediaThroughArgs): (request: Request) => Promise<Response> {
  const [projectId, origin, identity, binding, previewSecret, source] = args;
  return new HostMediaBridge({ projectId, origin, identity, binding, previewSecret, source }).handler();
}

/** @deprecated Use `HostMediaBridge.available(...)` instead. */
export function hostMediaAvailable(
  projectId: string,
  origin: string,
  binding: IMediaAuthorityBinding,
): Promise<boolean> {
  return HostMediaBridge.available(projectId, origin, binding);
}
