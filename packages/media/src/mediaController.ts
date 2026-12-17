import {
  MEDIA_COMPLETE_PATH,
  MEDIA_LIST_PATH,
  MEDIA_PUBLISH_PATH,
  MEDIA_SHARE_PATH,
  MEDIA_UPLOAD_PATH,
  parseMediaReference,
} from '@mosetta/content/media';
import type { IMediaResourcePort, IMediaResourceTarget, IMediaUploadInput } from '@mosetta/content/media';
import { Errors } from '@mosetta/core';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
import { MediaAuthError, MediaConfigError, MediaErrorMapper, MediaRequestError } from './errors';
import { MEDIA_JSON_MAX_BYTES, MEDIA_NO_STORE_HEADERS } from './mediaPaths';
import type { RootMediaResources } from './mediaResources';
import type { IMediaCompleteInput, IMediaShareInput } from './mediaValidation';

type TRootMediaPort = Omit<IMediaResourcePort, 'read'> & {
  readonly read: RootMediaResources['read'];
} & Partial<Pick<RootMediaResources, 'library' | 'approval'>>;

const ACTION_MAX_BYTES: Readonly<Partial<Record<TMediaMutationAction, number>>> = {
  library: 256 * 1024,
  approval: 64 * 1024,
};

type TMediaMutationAction = 'approval' | 'library' | 'upload' | 'complete' | 'publish' | 'share' | 'list';

const BEARER_HEADER_RE = /^Bearer ([^\s,]+)$/;

const MUTATION_ACTIONS: ReadonlyMap<string, TMediaMutationAction> = new Map([
  [MEDIA_UPLOAD_PATH, 'upload'],
  [MEDIA_COMPLETE_PATH, 'complete'],
  [MEDIA_PUBLISH_PATH, 'publish'],
  [MEDIA_SHARE_PATH, 'share'],
  [MEDIA_LIST_PATH, 'list'],
  ['/__mosetta__/media/approval', 'approval'],
  ['/__mosetta__/media/library', 'library'],
]);

function safePathnameOf(urlString: string): string {
  try {
    return new URL(urlString).pathname;
  } catch {
    // fallback: telemetry still logs the original URL string if parsing fails
    return urlString;
  }
}

/** Bounded JSON decoding, bearer extraction, and safe HTTP error responses for media routes. */
export class MediaHttpCodec {
  static async readJson(request: Request, maxBytes = MEDIA_JSON_MAX_BYTES): Promise<Record<string, unknown>> {
    const reader = request.body?.getReader();
    if (!reader) {
      throw new MediaRequestError('Media request body is required');
    }
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) {
          throw new MediaRequestError('Media request JSON body exceeds maximum allowed size');
        }
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      throw new MediaRequestError('Media request body is not valid JSON', {
        parentError: Errors.toError(error),
      });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new MediaRequestError('Media request JSON body must be an object');
    }
    return parsed as Record<string, unknown>;
  }

  static parseBearerToken(request: Request): string | null {
    const auth = request.headers.get('authorization');
    if (auth === null) return null;
    const match = BEARER_HEADER_RE.exec(auth);
    if (!match) {
      throw MediaAuthError.invalidPass('Malformed Authorization bearer header');
    }
    return match[1];
  }

  static toErrorResponse(error: unknown): Response {
    const failure = MediaErrorMapper.toBoundary(error);
    return Response.json(
      { error: { code: failure.code, message: failure.message } },
      { status: failure.status, headers: MEDIA_NO_STORE_HEADERS },
    );
  }
}

/** Fetch-only Root controller. Only its private native binding may choose the fixed project. */
export class RootMediaController {
  readonly projectId: string;

  readonly #resources: (originalPass: string | null) => Promise<TRootMediaPort>;

  constructor(
    projectId: string,
    resources: (originalPass: string | null) => Promise<TRootMediaPort>,
  ) {
    if (!projectId) {
      throw new MediaConfigError('RootMediaController requires a non-empty projectId');
    }
    this.projectId = projectId;
    this.#resources = resources;
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.#handleRequest(request);
    } catch (error) {
      const normalized = Errors.toError(error);
      const failure = MediaErrorMapper.toBoundary(normalized);
      logTelemetry(failure.status >= 500 ? 'error' : 'warn', 'media.controller.error', {
        projectId: this.projectId,
        path: safePathnameOf(request.url),
        method: request.method,
        status: failure.status,
        code: failure.code,
        error: safeErrorOf(normalized),
      });
      return MediaHttpCodec.toErrorResponse(normalized);
    }
  }

  async #handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const target = parseMediaReference(url.pathname);
    const isRead = target !== null;
    if (!this.#isAllowedMethod(request.method, isRead)) {
      return new Response(null, { status: 405, headers: { allow: isRead ? 'GET, HEAD' : 'POST' } });
    }
    const action = isRead ? null : (MUTATION_ACTIONS.get(url.pathname) ?? null);
    if (!isRead && !action) {
      return new Response(null, { status: 404 });
    }
    const token = MediaHttpCodec.parseBearerToken(request);
    const port = await this.#resources(token);
    if (target) {
      return this.#dispatchRead(port, target, { request, url });
    }
    const input = await MediaHttpCodec.readJson(request, ACTION_MAX_BYTES[action!] ?? MEDIA_JSON_MAX_BYTES);
    const value = await this.#dispatchMutation(port, action!, input);
    const conflict = action === 'library' && value && typeof value === 'object' && 'error' in value;
    return Response.json(value, { headers: MEDIA_NO_STORE_HEADERS, status: conflict ? 409 : 200 });
  }

  #dispatchRead(
    port: TRootMediaPort,
    target: IMediaResourceTarget,
    ctx: { readonly request: Request; readonly url: URL },
  ): Promise<Response> {
    const variant = ctx.url.searchParams.get('variant') === 'thumb' ? 'thumb' as const : undefined;
    return port.read({
      ...target,
      head: ctx.request.method === 'HEAD',
      range: ctx.request.headers.get('range') ?? undefined,
      grant: ctx.url.searchParams.get('mediaGrant') ?? undefined,
      ...(variant ? { variant } : {}),
    });
  }

  #isAllowedMethod(method: string, isRead: boolean): boolean {
    return isRead ? (method === 'GET' || method === 'HEAD') : method === 'POST';
  }

  #dispatchMutation(
    port: TRootMediaPort,
    action: TMediaMutationAction,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    switch (action) {
      case 'upload':
        return port.issue(input as unknown as IMediaUploadInput);
      case 'complete':
        return port.complete(input as unknown as IMediaCompleteInput);
      case 'publish':
        return port.publish(input as unknown as IMediaResourceTarget);
      case 'share':
        return port.share(input as unknown as IMediaShareInput);
      case 'approval':
        if (!port.approval) throw new MediaConfigError('Media approval is unavailable');
        return port.approval(input);
      case 'library':
        if (!port.library) throw new MediaConfigError('Media library is unavailable');
        return port.library(input);
      case 'list':
        if (!port.list) {
          throw new MediaConfigError('Media listing is not configured on this port');
        }
        return port.list(input);
      default:
        return Errors.assertNever(action, 'RootMediaController.dispatchMutation');
    }
  }
}
