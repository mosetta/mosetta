import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH, MEDIA_UPLOAD_PATH, mediaIssue } from '@mosetta/content/media';
import type { IMediaUploadInput, IMediaResourcePort } from '@mosetta/content/media';
import { readCapped } from './internal/httpHelpers';

export { MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH };

const ALLOWED_PATHS = new Set<string>([MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_SHARE_PATH]);
const ALLOWED_UPLOAD_KEYS = new Set<string>(['scopeId', 'name', 'type', 'size', 'sha256']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const SCOPE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const MAX_JSON_BYTES = 4096;

function mediaJson(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

async function parseUploadJson(request: Request): Promise<Record<string, unknown> | null> {
  if (!request.body) return null;
  try {
    const data = await readCapped(request, MAX_JSON_BYTES);
    const value: unknown = JSON.parse(new TextDecoder().decode(data));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    // safe: malformed, missing, or oversized upload JSON is rejected as 400 BAD_REQUEST
    return null;
  }
}

function isValidUploadInput(input: Record<string, unknown>): input is Record<string, unknown> & IMediaUploadInput {
  if (Object.keys(input).some((key) => !ALLOWED_UPLOAD_KEYS.has(key))) return false;
  return typeof input.scopeId === 'string' && SCOPE_ID_RE.test(input.scopeId)
    && typeof input.name === 'string' && input.name.length > 0 && input.name.length <= 200
    && typeof input.type === 'string'
    && typeof input.size === 'number'
    && typeof input.sha256 === 'string' && SHA256_RE.test(input.sha256);
}

function isValidCompleteInput(input: Record<string, unknown>): input is { readonly ticket: string } {
  return Object.keys(input).length === 1 && typeof input.ticket === 'string' && SHA256_RE.test(input.ticket);
}

async function dispatchMediaPort(pathname: string, input: Record<string, unknown>, port: IMediaResourcePort): Promise<Response> {
  if (pathname === MEDIA_PUBLISH_PATH) {
    return mediaJson(200, await port.publish(input as unknown as Parameters<IMediaResourcePort['publish']>[0]));
  }
  if (pathname === MEDIA_SHARE_PATH) {
    return mediaJson(200, await port.share(input as unknown as Parameters<IMediaResourcePort['share']>[0]));
  }
  if (pathname === MEDIA_COMPLETE_PATH) {
    if (!isValidCompleteInput(input)) return mediaJson(400, { error: { code: 'BAD_REQUEST' } });
    return mediaJson(200, await port.complete({ ticket: input.ticket }));
  }
  if (!isValidUploadInput(input)) return mediaJson(400, { error: { code: 'BAD_REQUEST' } });
  const issue = mediaIssue(input.type, input.size);
  if (issue) return mediaJson(400, { error: { code: 'MEDIA', message: issue } });
  return mediaJson(200, await port.issue(input));
}

/** The host supplies an original-credential-bound Root port, never provider credentials. */
export async function handleMediaUpload(request: Request, port: IMediaResourcePort | null): Promise<Response> {
  if (request.method !== 'POST') return mediaJson(405, { error: { code: 'METHOD' } });
  const pathname = new URL(request.url).pathname;
  if (!ALLOWED_PATHS.has(pathname)) return mediaJson(404, { error: { code: 'NOT_FOUND' } });
  if (!port) return mediaJson(503, { error: { code: 'MEDIA_AUTHORITY_UNAVAILABLE' } });
  const input = await parseUploadJson(request);
  if (!input) return mediaJson(400, { error: { code: 'BAD_REQUEST' } });
  try {
    return await dispatchMediaPort(pathname, input, port);
  } catch (error) {
    // fallback: only safe identity statuses cross the boundary; private store/network messages do not
    const failure = error as { status?: unknown };
    const status = failure?.status === 401 || failure?.status === 403 ? failure.status : 503;
    const code = status === 401 ? 'INVALID_PASS' : status === 403 ? 'FORBIDDEN' : 'IDENTITY_UNAVAILABLE';
    return mediaJson(status, { error: { code } });
  }
}
