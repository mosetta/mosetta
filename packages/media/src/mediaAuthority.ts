import { Errors } from '@mosetta/core';
import type { IMediaAuthorityProps, IRootSourceAdmission, IRootSourcePolicyPort } from '@mosetta/host-platform/bridges';
import { IdentityError } from '@mosetta/identity';
import { MediaRequestError, MediaUnavailableError } from './errors';
import { HOST_MEDIA_AVAILABILITY_PATH } from './hostMedia';
import { MediaHttpCodec } from './mediaController';
import { MEDIA_BRIDGE_PATH, MEDIA_NO_STORE_HEADERS } from './mediaPaths';
import { PortableMediaRuntime } from './mediaRuntime';
import type { IPortableMediaRuntime } from './mediaRuntime';
import { MediaValidator } from './mediaValidation';

export type { IMediaAuthorityProps } from '@mosetta/host-platform/bridges';

export type TMediaRuntimeFactory = IPortableMediaRuntime | (() => IPortableMediaRuntime);

/** Portable internal media authority server (availability probe + Root media controller + source admission). */
export class MediaAuthorityServer {
  static async serve(
    request: Request,
    runtimeOrFactory: TMediaRuntimeFactory,
    props: IMediaAuthorityProps = {},
  ): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (!url.pathname.startsWith(MEDIA_BRIDGE_PATH)) {
        return new Response(null, { status: 404 });
      }
      const rest = url.pathname.slice(MEDIA_BRIDGE_PATH.length);
      const separator = rest.indexOf('/');
      if (separator < 1) {
        throw new MediaRequestError('Media bridge URL is missing project identifier');
      }
      const projectId = rest.slice(0, separator);
      if (!MediaValidator.isProjectId(projectId) || (props.projectId && props.projectId !== projectId)) {
        throw new MediaRequestError('Media bridge project identifier is invalid or mismatched');
      }
      url.pathname = rest.slice(separator);
      const runtime = typeof runtimeOrFactory === 'function' ? runtimeOrFactory() : runtimeOrFactory;
      if (props.source) {
        if (props.source.slot !== 'content' || !runtime.sourcePolicy) {
          throw new MediaUnavailableError('Media source admission policy is unavailable');
        }
        await runtime.sourcePolicy.check(props.source);
      }
      if (url.pathname === HOST_MEDIA_AVAILABILITY_PATH) {
        return await MediaAuthorityServer.#serveAvailability({ request, url, projectId, runtime });
      }
      const controller = new PortableMediaRuntime(runtime).createController(projectId, props.source);
      return await controller.fetch(new Request(url, request));
    } catch (error) {
      return MediaHttpCodec.toErrorResponse(Errors.toError(error));
    }
  }

  static async bind(
    sourcePolicy: IRootSourcePolicyPort | null | undefined,
    projectId: string,
    source: IRootSourceAdmission,
  ): Promise<IMediaAuthorityProps> {
    if (!projectId || !MediaValidator.isProjectId(projectId) || source?.slot !== 'content') {
      throw new IdentityError('INVALID_REQUEST');
    }
    if (!sourcePolicy) {
      throw new IdentityError('IDENTITY_UNAVAILABLE');
    }
    await sourcePolicy.check(source);
    return { projectId, source };
  }

  static async #serveAvailability(params: {
    readonly request: Request;
    readonly url: URL;
    readonly projectId: string;
    readonly runtime: IPortableMediaRuntime;
  }): Promise<Response> {
    const { request, url, projectId, runtime } = params;
    if (
      request.method !== 'GET'
      || url.search
      || request.headers.has('authorization')
      || request.headers.has('cookie')
    ) {
      return new Response(null, { status: 400 });
    }
    const available = await PortableMediaRuntime.isAvailable(projectId, runtime);
    return new Response(null, {
      status: available ? 204 : 503,
      headers: MEDIA_NO_STORE_HEADERS,
    });
  }
}

/** @deprecated Use `MediaAuthorityServer.serve(...)` instead. */
export function serveMediaInternal(
  request: Request,
  runtimeOrFactory: TMediaRuntimeFactory,
  props: IMediaAuthorityProps = {},
): Promise<Response> {
  return MediaAuthorityServer.serve(request, runtimeOrFactory, props);
}

/** @deprecated Use `MediaAuthorityServer.bind(...)` instead. */
export function bindMediaInternal(
  sourcePolicy: IRootSourcePolicyPort | null | undefined,
  projectId: string,
  source: IRootSourceAdmission,
): Promise<IMediaAuthorityProps> {
  return MediaAuthorityServer.bind(sourcePolicy, projectId, source);
}
