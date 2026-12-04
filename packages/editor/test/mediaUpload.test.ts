import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiContainer } from '../../di/src/di';
import { MEDIA_UPLOAD_TOKEN } from '../../react/src/hooks/useMediaUpload';
import { ensureMediaUpload } from '../tiles/content/mediaUpload';
import { MEDIA_COMPLETE_PATH, MEDIA_PUBLISH_PATH, MEDIA_UPLOAD_PATH } from '../../content/src/media';

afterEach(() => {
  vi.unstubAllGlobals();
});
const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const signedHeaders = {
  'content-type': 'image/png',
  'cache-control': 'private, no-store',
  'if-none-match': '*',
  'x-amz-checksum-sha256': Buffer.from(digest, 'hex').toString('base64'),
};
function fixture(failFinalize = false) {
  vi.stubGlobal('window', { location: { search: '?scope=blog' }, addEventListener: vi.fn() });
  const send = vi.fn();
  const setRequestHeader = vi.fn();
  class Upload {
    status = 200;

    readonly upload: { onprogress?: (event: { lengthComputable: boolean; loaded: number; total: number }) => void } = {};

    onload?: () => void;

    onerror?: () => void;

    open = vi.fn();

    setRequestHeader = setRequestHeader;

    send(file: File) {
      send(file); this.upload.onprogress?.({ lengthComputable: true, loaded: file.size, total: file.size }); this.onload?.();
    }
  }
  vi.stubGlobal('XMLHttpRequest', Upload);
  const fetcher = vi.fn((path: string, _init?: RequestInit) => Promise.resolve(path === MEDIA_UPLOAD_PATH
    ? Response.json({ ticket: 'b'.repeat(64), expiresAtMs: Date.now() + 1000, upload: { method: 'PUT', url: 'https://private.invalid/staging/object', headers: signedHeaders } })
    : path === MEDIA_PUBLISH_PATH ? Response.json({ url: 'https://cdn.invalid/media/published.png' }) : failFinalize ? Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403 }) : Response.json({ reference: '/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222' })));
  vi.stubGlobal('fetch', fetcher);
  const di = new DiContainer(); ensureMediaUpload(di, MEDIA_UPLOAD_PATH);
  return { uploader: di.getByToken(MEDIA_UPLOAD_TOKEN), fetcher, send, setRequestHeader };
}
describe('browser scoped media handshake', () => {
  it('hashes the original File stream, PUTs staging and returns a private reference after completion', async () => {
    const f = fixture(); const file = new File(['abc'], 'picture.png', { type: 'image/png' }); const progress = vi.fn();
    expect(await f.uploader.upload(file, progress)).toBe('/__mosetta__/media/resource/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222'); expect(f.send).toHaveBeenCalledExactlyOnceWith(file);
    expect(f.setRequestHeader.mock.calls).toEqual(Object.entries(signedHeaders));
    expect(JSON.parse(f.fetcher.mock.calls[0][1]!.body as string)).toEqual({ scopeId: 'blog', name: 'picture.png', type: 'image/png', size: 3, sha256: digest });
    expect(f.fetcher.mock.calls[1][0]).toBe(MEDIA_COMPLETE_PATH); expect(JSON.parse(f.fetcher.mock.calls[1][1]!.body as string)).toEqual({ ticket: 'b'.repeat(64) }); expect(progress).toHaveBeenCalledWith(1);
  });
  it('propagates a fresh completion denial even after a successful staging PUT', async () => {
    const f = fixture(true); await expect(f.uploader.upload(new File(['abc'], 'x.png', { type: 'image/png' }))).rejects.toThrow('may not upload'); expect(f.send).toHaveBeenCalledTimes(1);
  }); it('keeps the original File preview local and publishes only on an explicit separate request', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-file-preview');
    const f = fixture(); const file = new File(['abc'], 'x.png', { type: 'image/png' }); const reference = await f.uploader.upload(file);
    expect(f.uploader.preview?.(reference)).toBe('blob:local-file-preview'); expect(create).toHaveBeenCalledWith(file); expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(await f.uploader.publish?.(reference)).toBe('https://cdn.invalid/media/published.png'); expect(f.fetcher.mock.calls[2][0]).toBe(MEDIA_PUBLISH_PATH);
    expect(JSON.parse(f.fetcher.mock.calls[2][1]!.body as string)).toEqual({ resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222' });
    create.mockRestore();
  });
});

describe('declared media support', () => {
  it('offers no uploader on an unsupported host', () => {
    vi.stubGlobal('window', { location: { search: '' }, addEventListener: vi.fn() });
    const di = new DiContainer();
    ensureMediaUpload(di, null);
    expect(di.hasByToken(MEDIA_UPLOAD_TOKEN)).toBe(false);
  });
});
