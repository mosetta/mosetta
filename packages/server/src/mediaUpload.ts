import { MEDIA_UPLOAD_PATH, mediaIssue, mediaObjectKey } from '@mosetta/content/media';
import { StoreConnectors, publicBaseOf } from '@mosetta/provider';
import type { IStoreConnector } from '@mosetta/provider';

// AN UPLOAD, SIGNED BY THE HOST: the editor asks for a place to put one file (its name, type and
// size); the host — the only one holding the store's key — answers with an address the browser
// PUTs the file to directly, good for this key, this type and this size only, for a few minutes.
// A video never travels through a server action or the Worker's memory. The host decides who
// may ask (the editors of the project); this module only turns a valid request into an address.
//
//   POST /__mosetta__/media/upload {"name": "…", "type": "video/mp4", "size": 12345}
//   → {"upload": {"method": "PUT", "url": "…", "headers": {…}}, "url": "<the file's public address>"}

export { MEDIA_UPLOAD_PATH };

const UPLOAD_SECONDS = 15 * 60;
// the key is unique by construction — the object may live in caches forever
const MEDIA_CACHE_CONTROL = 'public, max-age=31536000, immutable';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

export async function handleMediaUpload(request: Request, providers: readonly IStoreConnector[]): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: { code: 'METHOD' } });
  let input: { name?: unknown; type?: unknown; size?: unknown };
  try {
    input = (await request.json()) as typeof input;
  } catch {
    return json(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with name, type and size' } });
  }
  const { name, type, size } = input;
  if (typeof name !== 'string' || !name || name.length > 200 || typeof type !== 'string' || typeof size !== 'number') {
    return json(400, { error: { code: 'BAD_REQUEST', message: 'a JSON body with name, type and size' } });
  }
  const issue = mediaIssue(type, size);
  if (issue) return json(400, { error: { code: 'MEDIA', message: issue } });

  // the project's media store when it has one (a project on the platform's shared distribution),
  // else its public code store (a project that owns its distribution)
  const manager = new StoreConnectors(providers);
  const handle = manager.pick('media', 'put') ?? manager.pick('public-code', 'put');
  if (!handle || handle.provider.connector.transport !== 's3' || !handle.provider.connector.credentials) {
    return json(501, { error: { code: 'NO_MEDIA_STORE', message: 'this project has no store that takes uploads' } });
  }
  const key = mediaObjectKey(name, type);
  const headers = { 'content-type': type, 'cache-control': MEDIA_CACHE_CONTROL };
  const url = await handle.presignPut(key, { ...headers, 'content-length': String(size) }, UPLOAD_SECONDS);
  // where the public reads it: the web connector of the same store, else the public code base
  const web = providers.find((p) => p.store === handle.provider.store && p.connector.transport === 'web');
  const base = (web?.connector.transport === 'web' ? web.connector.url : '') || publicBaseOf(providers);
  return json(200, { upload: { method: 'PUT', url, headers }, url: `${base.endsWith('/') ? base : `${base}/`}${key}` });
}
