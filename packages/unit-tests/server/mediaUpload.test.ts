// The host signs an upload: a valid request (name, type, size) becomes a presigned PUT to the
// project's media store (else its public code store) plus the file's public address; anything
// else is refused with the reason.
import { describe, expect, it } from 'vitest';
import { handleMediaUpload } from '../../server/src/mediaUpload';
import { parseStoreConnectors } from '../../provider/src/provider';

const credentials = { accessKeyId: 'AK', secretAccessKey: 'SK' };
const shared = parseStoreConnectors([
  { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/platform/' } },
  { name: 'media', store: 'media', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/projects/p1/' } },
  { name: 'media-upload', store: 'media', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'mosetta-cdn', prefix: 'projects/p1/', credentials } },
]);
const own = parseStoreConnectors([
  { name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/acme/' } },
  { name: 'code-upload', store: 'public-code', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'mosetta-cdn', prefix: 'acme/', credentials } },
]);
const ask = (providers: typeof shared, body: unknown) => handleMediaUpload(new Request('https://acme.mosetta.app/__mosetta__/media/upload', { method: 'POST', body: JSON.stringify(body) }), providers);

describe('signing a media upload', () => {
  it('a video for the project\'s media store: a presigned PUT and the address it will be read at', async () => {
    const res = await ask(shared, { name: 'Launch.mp4', type: 'video/mp4', size: 5_000_000 });
    expect(res.status).toBe(200);
    const body = await res.json() as { upload: { method: string; url: string; headers: Record<string, string> }; url: string };
    const put = new URL(body.upload.url);
    expect(put.origin + put.pathname).toMatch(/^https:\/\/r2\.example\/mosetta-cdn\/projects\/p1\/media\/\d{4}\/\d{2}\/[a-z0-9]+-launch\.mp4$/);
    expect(put.searchParams.get('X-Amz-SignedHeaders')).toBe('cache-control;content-length;content-type;host');
    expect(body.upload.headers['content-type']).toBe('video/mp4');
    expect(body.upload.headers, 'the browser sets the length itself').not.toHaveProperty('content-length');
    expect(body.url).toBe(`https://cdn.example/projects/p1/${put.pathname.slice('/mosetta-cdn/projects/p1/'.length)}`);
  });

  it('a project with its own distribution uploads into its public code store', async () => {
    const body = await (await ask(own, { name: 'a.png', type: 'image/png', size: 10 })).json() as { url: string };
    expect(body.url).toMatch(/^https:\/\/cdn\.example\/acme\/media\//);
  });

  it('refuses what may not go up, and says where it cannot', async () => {
    expect((await ask(shared, { name: 'x.html', type: 'text/html', size: 10 })).status).toBe(400);
    expect((await ask(shared, { name: 'big.mp4', type: 'video/mp4', size: 200 * 1024 * 1024 })).status).toBe(400);
    expect((await ask(shared, { type: 'video/mp4', size: 10 })).status).toBe(400);
    const readOnly = parseStoreConnectors([{ name: 'code', store: 'public-code', intent: 'read', connector: { transport: 'web', url: 'https://cdn.example/' } }]);
    expect((await ask(readOnly, { name: 'a.png', type: 'image/png', size: 10 })).status).toBe(501);
  });
});
