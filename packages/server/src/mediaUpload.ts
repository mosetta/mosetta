import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, MEDIA_UPLOAD_PATH, mediaIssue } from '@mosetta/content/media';
import type { IMediaUploadInput, IMediaResourcePort } from '@mosetta/content/media';

export { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH };

const json = (status: number, body: unknown): Response => Response.json(body, {
  status, headers: { 'cache-control': 'no-store' },
});

/** The host supplies an original-credential-bound Root port, never provider credentials. */
export async function handleMediaUpload(request: Request, port: IMediaResourcePort | null): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
  const pathname = new URL(request.url).pathname;
  if (![MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH].includes(pathname)) return json(404, { error: { code: 'NOT_FOUND' } });
  if (!port) return json(503, { error: { code: 'MEDIA_AUTHORITY_UNAVAILABLE' } });
  let input: Record<string, unknown>;
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new Error('Missing JSON');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 4096) throw new Error('Large JSON');
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel();
    }
    const data = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset); offset += chunk.byteLength;
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(data));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid JSON');
    input = value as Record<string, unknown>;
  } catch {
    return json(400, { error: { code: 'BAD_REQUEST' } });
  }
  try {
    if (pathname === MEDIA_PUBLISH_PATH) return json(200, await port.publish(input as unknown as Parameters<IMediaResourcePort['publish']>[0]));
    if (pathname === MEDIA_SHARE_PATH) return json(200, await port.share(input as unknown as Parameters<IMediaResourcePort['share']>[0]));
    if (pathname === MEDIA_COMPLETE_PATH) {
      if (Object.keys(input).length !== 1 || typeof input.ticket !== 'string' || !/^[a-f0-9]{64}$/.test(input.ticket)) return json(400, { error: { code: 'BAD_REQUEST' } });
      return json(200, await port.complete({ ticket: input.ticket }));
    }
    if (Object.keys(input).some((key) => !['scopeId', 'name', 'type', 'size', 'sha256'].includes(key))
      || typeof input.scopeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(input.scopeId)
      || typeof input.name !== 'string' || !input.name || input.name.length > 200
      || typeof input.type !== 'string' || typeof input.size !== 'number'
      || typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.sha256)) return json(400, { error: { code: 'BAD_REQUEST' } });
    const issue = mediaIssue(input.type, input.size);
    if (issue) return json(400, { error: { code: 'MEDIA', message: issue } });
    return json(200, await port.issue(input as unknown as IMediaUploadInput));
  } catch (error) {
    const failure = error as { status?: unknown; code?: unknown };
    // Only safe identity statuses cross the boundary; private store/network messages do not.
    const status = failure?.status === 401 || failure?.status === 403 ? failure.status : 503;
    return json(status, { error: { code: status === 401 ? 'INVALID_PASS' : status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE' } });
  }
}
