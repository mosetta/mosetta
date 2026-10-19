// A presigned address carries its signature in the query: good for one method and key, for its
// expiry, and only with the headers signed at their exact values — a browser holding it cannot
// change the file's type or size. The dev store verifies with the same code that signs.
import { describe, expect, it } from 'vitest';
import { presignUrl, verifyPresigned } from '../../provider/src/sigv4';
import { ConnectorHandle } from '../../provider/src/handle';

const credentials = { accessKeyId: 'AK', secretAccessKey: 'SK' };
const lookup = (id: string) => (id === 'AK' ? 'SK' : null);
const at = new Date('2026-09-29T10:00:00Z');
const headers = { 'content-type': 'video/mp4', 'content-length': '1234', 'cache-control': 'public, max-age=31536000, immutable' };

async function presigned() {
  return presignUrl({ method: 'PUT', url: 'https://r2.example/mosetta-cdn/projects/p1/media/2026/09/a-clip.mp4', credentials, headers, expiresSeconds: 900, now: at });
}
const put = (url: string, h: Record<string, string> = headers, method = 'PUT') => new Request(url, { method, headers: h });

describe('presigned addresses', () => {
  it('name the signed headers and verify with exactly them', async () => {
    const url = new URL(await presigned());
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('cache-control;content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(await verifyPresigned(put(url.toString()), lookup, new Date(at.getTime() + 60_000))).toEqual({ accessKeyId: 'AK' });
  });

  it('refuse another type, another size, another method, another key, a stranger\'s key, a late request', async () => {
    const url = await presigned();
    const later = new Date(at.getTime() + 60_000);
    expect(await verifyPresigned(put(url, { ...headers, 'content-type': 'text/html' }), lookup, later), 'type').toBeNull();
    expect(await verifyPresigned(put(url, { ...headers, 'content-length': '99999999' }), lookup, later), 'size').toBeNull();
    expect(await verifyPresigned(put(url, headers, 'DELETE'), lookup, later), 'method').toBeNull();
    expect(await verifyPresigned(put(url.replace('a-clip', 'b-clip')), lookup, later), 'key').toBeNull();
    expect(await verifyPresigned(put(url), () => null, later), 'unknown key').toBeNull();
    expect(await verifyPresigned(put(url), lookup, new Date(at.getTime() + 901_000)), 'expired').toBeNull();
  });

  it('a handle signs only for a credentialed store it may write', async () => {
    const writable = new ConnectorHandle({ name: 'm', store: 'media', intent: 'read-write', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'mosetta-cdn', prefix: 'projects/p1/', credentials } });
    const url = new URL(await writable.presignPut('media/x.mp4', { 'content-type': 'video/mp4' }, 60));
    expect(url.pathname).toBe('/mosetta-cdn/projects/p1/media/x.mp4');
    const readOnly = new ConnectorHandle({ name: 'm', store: 'media', intent: 'read', connector: { transport: 's3', endpoint: 'https://r2.example/', bucket: 'mosetta-cdn', credentials } });
    expect(() => readOnly.presignPut('media/x.mp4', {}, 60)).toThrow();
    await expect(presignUrl({ method: 'PUT', url: 'https://r2.example/b/k', credentials, expiresSeconds: 99_999 })).rejects.toThrow(/expiry/);
  });
});
