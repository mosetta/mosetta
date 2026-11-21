import { IdentityError } from '@mosetta/identity';
import { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, parseMediaReference } from '@mosetta/content/media';
import type { IMediaResourcePort, IMediaUploadInput, IMediaResourceTarget } from '@mosetta/content/media';
import { logTelemetry, safeErrorOf } from '@mosetta/host-platform/platform';
export async function mediaJson(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader)
    throw new IdentityError('INVALID_REQUEST');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done)
        break;
      size += next.value.byteLength;
      if (size > 4096)
        throw new IdentityError('INVALID_REQUEST');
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
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new IdentityError('INVALID_REQUEST');
  }
}
export const mediaFailure = (error: unknown): Response => {
  const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
  return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: { 'cache-control': 'no-store' } });
};
/** Fetch-only Root controller. Only its private native binding may choose the fixed project. */
export class RootMediaController {
  constructor(readonly projectId: string, private readonly resources: (originalPass: string | null) => Promise<IMediaResourcePort>) {
    if (!projectId)
      throw new IdentityError('INVALID_CONFIG');
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const target = parseMediaReference(url.pathname);
      const isRead = target !== null;
      if (isRead && !['GET', 'HEAD'].includes(request.method) || !isRead && request.method !== 'POST')
        return new Response(null, { status: 405, headers: { allow: isRead ? 'GET, HEAD' : 'POST' } });
      if (!isRead && ![MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH].includes(url.pathname))
        return new Response(null, { status: 404 });
      const auth = request.headers.get('authorization');
      const match = auth === null ? null : /^Bearer ([^\s,]+)$/.exec(auth);
      if (auth !== null && !match)
        throw new IdentityError('INVALID_PASS');
      const port = await this.resources(match?.[1] ?? null);
      if (target)
        return await port.read({ ...target, head: request.method === 'HEAD', range: request.headers.get('range') ?? undefined, grant: url.searchParams.get('mediaGrant') ?? undefined });
      const input = await mediaJson(request);
      let value: unknown;
      switch (url.pathname) {
        case MEDIA_UPLOAD_PATH:
          value = await port.issue(input as unknown as IMediaUploadInput);
          break;
        case MEDIA_COMPLETE_PATH:
          value = await port.complete(input as unknown as {
            ticket: string;
          });
          break;
        case MEDIA_PUBLISH_PATH:
          value = await port.publish(input as unknown as IMediaResourceTarget);
          break;
        default: value = await port.share(input as unknown as {
          previewToken: string;
          expiresAtMs: number;
        });
      }
      return Response.json(value, { headers: { 'cache-control': 'no-store' } });
    } catch (error) {
      const failure = error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
      logTelemetry(failure.status >= 500 ? 'error' : 'warn', 'media.controller.error', {
        projectId: this.projectId,
        path: new URL(request.url).pathname,
        method: request.method,
        status: failure.status,
        code: failure.code,
        error: safeErrorOf(error),
      });
      return mediaFailure(error);
    }
  }
}
