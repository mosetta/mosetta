import { describe, expect, it } from 'vitest';
import { PreviewContentCapability } from '../../content/src/previewCapability';
import { CapabilityError } from '../../stores/src/capability';
import type { IStoreCapability } from '../../stores/src/stores';

const selected = 'pages/blog/drafts/draft-shared.json';
function fixture(key = selected) {
  const documents: Record<string, unknown> = {
    [selected]: { text: 'explicitly shared draft' },
    'pages/blog/drafts/draft-other1.json': { text: 'another draft, same resource' },
    'pages/blog/drafts/draft-shared.json.extra': { text: 'prefix match is not a grant' },
    'pages/secret/drafts/draft-other2.json': { text: 'another resource' },
    'conversations/alice/index.json': { title: 'private conversation' },
    'notes.json': { text: 'private notes' },
    'prefabs/card/prefab.json': { live: 1, versions: { 1: 'published' }, type: 'unit' },
    'prefabs/card/versions/1.json': { root: { id: 'published card' } },
    'prefabs/card/drafts/draft-card01.json': { text: 'unshared prefab draft' },
    'pages/blog/versions/3.json': { text: 'selected revision' },
  };
  const raw: IStoreCapability = {
    get: (path) => Promise.resolve(path in documents ? Response.json(documents[path]) : new Response(null, { status: 404 })),
    conditionalGet: () => Promise.resolve(new Response(null, { status: 304 })),
    list: (prefix) => Promise.resolve(Object.keys(documents).filter((path) => path.startsWith(prefix)).map((path) => ({ key: path, size: 1, etag: '' }))),
    put: () => {
      throw new Error('No raw write');
    },
    delete: () => {
      throw new Error('No raw deletion');
    },
  };
  return { reader: new PreviewContentCapability(raw, key), raw };
}

describe('a preview content capability', () => {
  it('reads the selected document without granting another draft or personal document', async () => {
    const { reader } = fixture();
    expect(await (await reader.get(selected)).json()).toEqual({ text: 'explicitly shared draft' });
    expect((await reader.conditionalGet(selected, 'etag')).status).toBe(304);
    for (const key of ['pages/blog/drafts/draft-other1.json', 'pages/secret/drafts/draft-other2.json', 'notes.json', 'conversations/alice/index.json']) {
      expect((await reader.get(key)).status).toBe(404);
      expect((await reader.conditionalGet(key, 'etag')).status).toBe(404);
    }
  });

  it('uses a published prefab across scopes without exposing its draft', async () => {
    const { reader } = fixture();
    expect(await (await reader.get('prefabs/card/versions/1.json')).json()).toEqual({ root: { id: 'published card' } });
    expect((await reader.get('prefabs/card/drafts/draft-card01.json')).status).toBe(404);
  });

  it('lists only the exact selected key, including when a raw prefix matches other objects', async () => {
    const { reader } = fixture();
    expect((await reader.list('pages/blog/drafts/')).map(({ key }) => key)).toEqual([selected]);
    expect((await reader.list('')).filter(({ key }) => key.includes('/drafts/')).map(({ key }) => key)).toEqual([selected]);
    expect(await reader.list('conversations/')).toEqual([]);
  });

  it('also supports one explicitly selected revision and never admits an arbitrary key', async () => {
    const { reader, raw } = fixture('pages/blog/versions/3.json');
    expect((await reader.get('pages/blog/versions/3.json')).status).toBe(200);
    expect((await reader.get(selected)).status).toBe(404);
    expect(() => new PreviewContentCapability(raw, 'notes.json')).toThrow(/one draft or revision/);
    expect(() => new PreviewContentCapability(raw, 'pages/blog/drafts/')).toThrow(CapabilityError);
    expect(() => reader.put('pages/blog/versions/3.json', '{}')).toThrow(/read-only/);
    expect(() => reader.delete('pages/blog/versions/3.json')).toThrow(/read-only/);
  });
});
