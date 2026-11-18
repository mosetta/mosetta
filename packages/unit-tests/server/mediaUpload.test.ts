import { describe, expect, it, vi } from 'vitest';
import { handleMediaUpload, MEDIA_UPLOAD_PATH, MEDIA_COMPLETE_PATH } from '../../server/src/mediaUpload';
import type { IMediaUploadInput, IMediaResourcePort } from '../../content/src/media';

const input = { scopeId: 'common', name: 'Launch.mp4', type: 'video/mp4', size: 5_000_000, sha256: 'a'.repeat(64) };
const upload = { ticket: 'b'.repeat(64), expiresAtMs: Date.now() + 1000, upload: { method: 'PUT' as const, url: 'https://private.invalid/staging/object', headers: { 'content-type': 'video/mp4' } } };
const fixture = () => ({ publish: vi.fn(() => Promise.resolve({ url: 'https://cdn.invalid/media/fixed.mp4' })), share: vi.fn(() => Promise.resolve({ grant: null })), read: vi.fn(() => Promise.resolve(new Response())), issue: vi.fn((_input: IMediaUploadInput) => Promise.resolve(upload)), complete: vi.fn(() => Promise.resolve({ reference: '/private/media/ref', resourceId: 'one', incarnation: 'two', size: 5_000_000, type: 'video/mp4' })) });
const ask = (port: IMediaResourcePort | null, body: unknown, path = MEDIA_UPLOAD_PATH, method = 'POST') => handleMediaUpload(new Request('https://project.invalid' + path, { method, body: JSON.stringify(body) }), port);

describe('private staged media HTTP protocol', () => {
  it('returns the private upload and opaque ticket, then asks Root to finalize before revealing a public URL', async () => {
    const port = fixture(); const res = await ask(port, input); expect(res.status).toBe(200); expect(await res.json()).toEqual(upload);
    expect(port.issue).toHaveBeenCalledExactlyOnceWith(input);
    const final = await ask(port, { ticket: upload.ticket }, MEDIA_COMPLETE_PATH); expect(await final.json()).toEqual({ reference: '/private/media/ref', resourceId: 'one', incarnation: 'two', size: 5_000_000, type: 'video/mp4' });
    expect(port.complete).toHaveBeenCalledExactlyOnceWith({ ticket: upload.ticket }); expect(res.headers.get('cache-control')).toBe('no-store');
  });
  it('preserves file size/type/name validation and requires explicit scope and checksum', async () => {
    const port = fixture();
    for (const bad of [{ ...input, type: 'text/html' }, { ...input, size: 200 * 1024 * 1024 }, { ...input, name: '' }, { ...input, scopeId: undefined }, { ...input, sha256: undefined }, { ...input, scopeId: '*' }, { ...input, proof: { personId: 'owner' } }]) expect((await ask(port, bad)).status).toBe(400);
    expect(port.issue).not.toHaveBeenCalled();
  });
  it('rejects extra finalize claims and malformed or oversized JSON before touching the port', async () => {
    const port = fixture(); expect((await ask(port, { ticket: upload.ticket, finalKey: 'media/evil' }, MEDIA_COMPLETE_PATH)).status).toBe(400);
    expect((await ask(port, { ticket: 'wrong' }, MEDIA_COMPLETE_PATH)).status).toBe(400);
    expect((await handleMediaUpload(new Request('https://project.invalid' + MEDIA_UPLOAD_PATH, { method: 'POST', body: 'x'.repeat(4097) }), port)).status).toBe(400);
    expect(port.complete).not.toHaveBeenCalled();
  });
  it('requires a private Root port and never falls back to old provider credentials', async () => {
    expect((await ask(null, input)).status).toBe(503); expect((await ask(fixture(), input, MEDIA_UPLOAD_PATH, 'PUT')).status).toBe(405);
    for (const status of [401, 403, 503]) {
      const port = fixture(); port.issue.mockRejectedValue({ status, message: 'private credential must not escape' }); const response = await ask(port, input); expect(response.status).toBe(status); expect(await response.text()).not.toContain('credential');
    }
  });
});
