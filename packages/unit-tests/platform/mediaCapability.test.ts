import { describe, it, expect, vi } from 'vitest';
import { StoreCapabilityCore } from '../../stores/src/capability';
import type { IStoreConnector } from '../../stores/src/model';
const provider = (transport: 'web' | 's3', store: IStoreConnector['store'] = 'content'): IStoreConnector => ({ name: 'fixture', store, intent: 'read-write', connector: transport === 'web' ? { transport, url: 'https://private.invalid/project/' } : { transport, endpoint: 'https://private.invalid/', bucket: 'working', prefix: 'project/', credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture-secret' } } });
describe('media cannot escape through general STORE', () => {
  it('denies reserved private staging/save keys before any read, conditional read or write I/O', async () => {
    const send = vi.fn(() => Promise.resolve(new Response()));
    const capability = new StoreCapabilityCore({ provider: provider('s3'), mode: 'read-write' }, send);
    for (const key of ['__mosetta_media__', '__mosetta_media__/staging/a', '__mosetta_media__/saved/a']) {
      expect(() => capability.get(key)).toThrow();
      expect(() => capability.conditionalGet(key, null)).toThrow();
      expect(() => capability.put(key, 'bytes')).toThrow();
      expect(() => capability.delete(key)).toThrow();
      expect(await capability.list(key)).toEqual([]);
    }
    expect(send).not.toHaveBeenCalled();
  });
  it('denies equivalent decoded and URL-normalized private paths for web providers', () => {
    const send = vi.fn(() => Promise.resolve(new Response()));
    const capability = new StoreCapabilityCore({ provider: provider('web'), mode: 'read' }, send);
    for (const key of ['%5f%5fmosetta_media__/saved/a', 'x/%2e%2e/__mosetta_media__/saved/a', '%2f__mosetta_media__/saved/a'])
      expect(() => capability.get(key)).toThrow();
    expect(send).not.toHaveBeenCalled();
  });
  it('hides private media from root listings and denies general media writes even with an RW declaration', async () => {
    const xml = '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>project/__mosetta_media__/saved/a</Key><Size>1</Size><ETag>x</ETag></Contents><Contents><Key>project/pages/home/page.json</Key><Size>1</Size><ETag>y</ETag></Contents></ListBucketResult>';
    const send = vi.fn(() => Promise.resolve(new Response(xml)));
    const content = new StoreCapabilityCore({ provider: provider('s3'), mode: 'read-write' }, send);
    expect((await content.list('')).map(one => one.key)).toEqual(['pages/home/page.json']);
    send.mockClear();
    const media = new StoreCapabilityCore({ provider: provider('s3', 'media'), mode: 'read-write' }, send);
    expect(() => media.put('media/x.png', 'bytes')).toThrow();
    expect(() => media.delete('media/x.png')).toThrow();
    expect(send).not.toHaveBeenCalled();
  });
});
