import { describe, expect, it } from 'vitest';
import { createStoreCapability, storeGrantFor } from '../../server/src/storeGrant';
import type { IHostStoreGrant } from '../../server/src/storeGrant';
import type { ICapabilityGrant } from '../../stores/src/stores';

const grant: ICapabilityGrant = {
  provider: { name: 'content', store: 'content', intent: 'read-write', connector: { transport: 'web', url: 'https://content.test/' } },
  mode: 'read',
};

describe('the host selects the content view', () => {
  const request = new Request('https://site.test/?previewToken=blog.draft-shared');

  it('derives an exact key only for a preview, independently of a read-only action store', () => {
    const verified = { reader: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) }, isolationKey: 'fixture-sealed-view' };
    expect(storeGrantFor(grant, request, 'preview')).not.toHaveProperty('previewKey');
    expect(storeGrantFor(grant, request, 'preview', [], undefined, verified)).toMatchObject({ view: 'preview', previewKey: 'pages/blog/drafts/draft-shared.json' });
    expect(storeGrantFor(grant, request, 'action')).toMatchObject({ mode: 'read', view: 'action' });
    expect(storeGrantFor(grant, request, 'action')).not.toHaveProperty('previewKey');
    expect(storeGrantFor(grant, request, 'public')).not.toHaveProperty('previewKey');
    expect(storeGrantFor(grant, new Request('https://site.test/?previewToken=prefab.card.r3'), 'preview', [], undefined, verified).previewKey).toBe('prefabs/card/versions/3.json');
  });

  it('fails closed for an absent or malformed preview target without reading a private document', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      calls.push(input instanceof Request ? input.url : input.toString());
      return Promise.resolve(Response.json({ secret: true }));
    };
    for (const url of ['https://site.test/', 'https://site.test/?previewToken=../notes.json']) {
      const capability = createStoreCapability(storeGrantFor(grant, new Request(url), 'preview'), fetchImpl);
      expect((await capability.get('notes.json')).status).toBe(404);
    }
    expect(calls).toEqual([]);
  });

  it('cannot widen a published-only grant with a selected preview key and rejects missing context', async () => {
    const capability = createStoreCapability(storeGrantFor({ ...grant, published: true }, request, 'preview'));
    expect((await capability.get('pages/blog/drafts/draft-shared.json')).status).toBe(404);
    expect(() => createStoreCapability(grant as IHostStoreGrant)).toThrow(/Missing content access context/);
  });
});
