import { IdentityError } from '@mosetta/identity';
import type { IMediaAuthorityProps, IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { HOST_MEDIA_AVAILABILITY_PATH } from './hostMedia';
import { MEDIA_BRIDGE_PATH } from './mediaPaths';
import { mediaFailure } from './mediaController';
import { portableRootMediaAvailable, portableRootMediaController } from './mediaRuntime';
import type { IPortableMediaRuntime } from './mediaRuntime';

export type { IMediaAuthorityProps } from '@mosetta/host-platform/bridges';

export type TMediaRuntimeFactory = IPortableMediaRuntime | (() => IPortableMediaRuntime);

/** Portable internal media authority HTTP handler (availability probe + Root media controller). */
export async function serveMediaInternal(
  request: Request,
  runtimeOrFactory: TMediaRuntimeFactory,
  props: IMediaAuthorityProps = {},
): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(MEDIA_BRIDGE_PATH)) return new Response(null, { status: 404 });
    const rest = url.pathname.slice(MEDIA_BRIDGE_PATH.length);
    const separator = rest.indexOf('/');
    if (separator < 1) throw new IdentityError('INVALID_REQUEST');
    const projectId = rest.slice(0, separator);
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(projectId) || props.projectId && props.projectId !== projectId) {
      throw new IdentityError('INVALID_REQUEST');
    }
    url.pathname = rest.slice(separator);
    const runtime = typeof runtimeOrFactory === 'function' ? runtimeOrFactory() : runtimeOrFactory;
    if (props.source) {
      if (props.source.slot !== 'content' || !runtime.sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
      await runtime.sourcePolicy.check(props.source);
    }
    if (url.pathname === HOST_MEDIA_AVAILABILITY_PATH) {
      if (request.method !== 'GET' || url.search || request.headers.has('authorization') || request.headers.has('cookie')) {
        return new Response(null, { status: 400 });
      }
      return new Response(null, {
        status: await portableRootMediaAvailable(projectId, runtime) ? 204 : 503,
        headers: { 'cache-control': 'no-store' },
      });
    }
    return await portableRootMediaController(projectId, runtime, props.source).fetch(new Request(url, request));
  } catch (error) {
    return mediaFailure(error);
  }
}

/** Portable internal media source admission binder. */
export async function bindMediaInternal(
  sourcePolicy: IRootSourcePolicyPort | null | undefined,
  projectId: string,
  source: IRootSourceAdmission,
): Promise<IMediaAuthorityProps> {
  if (!projectId || !/^[A-Za-z0-9_-]{1,200}$/.test(projectId) || source?.slot !== 'content') {
    throw new IdentityError('INVALID_REQUEST');
  }
  if (!sourcePolicy) throw new IdentityError('IDENTITY_UNAVAILABLE');
  await sourcePolicy.check(source);
  return { projectId, source };
}
