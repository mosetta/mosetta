import type { IRootSourceAdmission } from '@mosetta/host-platform/bridges';
import { IdentityError } from '@mosetta/identity';
import { MEDIA_BRIDGE_PATH } from './mediaPaths';
import { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, parseMediaReference } from '@mosetta/content/media';
import { cookieValues, verifyViewGrant } from '@mosetta/host-platform/tokens';
export interface IMediaAuthorityBinding {
  fetch(request: Request): Promise<Response>;
}
export interface IMediaAuthorityFactory extends IMediaAuthorityBinding { bindMedia(projectId: string, source: IRootSourceAdmission): Promise<IMediaAuthorityBinding> }
export interface IHostMediaIdentity {
  forward(request: Request, send: (request: Request) => Promise<Response>): Promise<Response>;
}
export const hostMediaPath = (pathname: string) => [MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH].includes(pathname) || parseMediaReference(pathname) !== null;
async function sharedMediaGrants(request: Request, secret: string | null): Promise<readonly string[]> {
  if (!secret)
    return [];
  const host = new URL(request.url).hostname;
  const names = new Set<string>();
  const grants = new Set<string>();
  let checked = 0;
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const name = part.trim().split('=')[0];
    if (name.startsWith('mosetta-preview.'))
      names.add(name);
  }
  for (const name of names)
    for (const token of cookieValues(request, name)) {
      if (++checked > 32)
        return [...grants];
      const verified = await verifyViewGrant(token, host, secret);
      const grant = verified?.grant as {
        mediaGrant?: unknown;
      } | undefined;
      if (verified && typeof grant?.mediaGrant === 'string')
        grants.add(grant.mediaGrant);
    }
  return [...grants];
}
/** Fixed private destination; public references avoid identity and technical-cookie verification. */
export function hostMediaThrough(projectId: string, origin: string, identity: IHostMediaIdentity | null, binding: IMediaAuthorityBinding, previewSecret: string | null, source?: IRootSourceAdmission) {
  if (!projectId)
    throw new IdentityError('INVALID_CONFIG');
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!hostMediaPath(url.pathname))
      throw new IdentityError('INVALID_REQUEST');
    const read = parseMediaReference(url.pathname) !== null;
    url.pathname = MEDIA_BRIDGE_PATH + encodeURIComponent(projectId) + url.pathname;
    const target = new Request(new URL(url.pathname + url.search, origin), request);
    let port = binding;
    if (source) {
      const factory = binding as Partial<IMediaAuthorityFactory>; if (!factory.bindMedia) throw new IdentityError('IDENTITY_UNAVAILABLE');
      port = await factory.bindMedia(projectId, source);
    }
    if (read) {
      const headers = new Headers();
      if (request.headers.has('range'))
        headers.set('range', request.headers.get('range')!);
      const response = await port.fetch(new Request(target, { headers }));
      if (response.status !== 401)
        return response;
      await response.body?.cancel();
      for (const grant of await sharedMediaGrants(request, previewSecret)) {
        const addressed = new URL(target.url);
        addressed.searchParams.set('mediaGrant', grant);
        const shared = await port.fetch(new Request(addressed, { method: request.method, headers }));
        if (shared.status !== 401)
          return shared;
        await shared.body?.cancel();
      }
      if (!identity)
        return Response.json({ error: { code: 'INVALID_PASS' } }, { status: 401, headers: { 'cache-control': 'no-store' } });
    }
    if (!identity) {
      const headers = new Headers(target.headers);
      headers.delete('authorization');
      headers.delete('cookie');
      return port.fetch(new Request(target, { headers }));
    }
    return identity.forward(target, forwarded => port.fetch(forwarded));
  };
}

/** Private metadata probe; the public host never routes this operation into Root. */
export const HOST_MEDIA_AVAILABILITY_PATH = '/__mosetta__/media/availability';
export async function hostMediaAvailable(projectId: string, origin: string, binding: IMediaAuthorityBinding): Promise<boolean> {
  try {
    const url = new URL(MEDIA_BRIDGE_PATH + encodeURIComponent(projectId) + HOST_MEDIA_AVAILABILITY_PATH, origin);
    const response = await binding.fetch(new Request(url, { method: 'GET', redirect: 'manual' }));
    await response.body?.cancel(); return response.status === 204;
  } catch {
    return false;
  }
}
