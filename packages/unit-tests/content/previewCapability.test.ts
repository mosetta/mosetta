import { describe, expect, it } from 'vitest';
import { contentBlobOf, MANIFEST_PATH } from '../../content/src/manifest';
import { PreviewContentCapability } from '../../content/src/previewCapability';
import { CapabilityError } from '../../stores/src/capability';
import type { IStoreCapability } from '../../stores/src/stores';

const selectedDraftBlob = contentBlobOf({ text: 'explicitly shared draft' });
const otherDraftBlob = contentBlobOf({ text: 'another draft, same resource' });
const cardBlob = contentBlobOf({ root: { id: 'published card' } });
const devDraftKey = 'pages/blog/drafts/draft-shared.json';

function fixture(key = selectedDraftBlob.key) {
  const documents: Record<string, unknown> = {
    [MANIFEST_PATH]: {
      version: 1,
      revision: 1,
      generation: '1-xyz',
      config: {},
      icon: null,
      routes: [],
      gone: [],
      prefabs: { card: { rev: 1, blob: cardBlob.key, type: 'unit' } },
      roots: { v: 1, pages: {}, prefabs: {} },
    },
    [selectedDraftBlob.key]: { text: 'explicitly shared draft' },
    [otherDraftBlob.key]: { text: 'another draft, same resource' },
    [cardBlob.key]: { root: { id: 'published card' } },
    [devDraftKey]: { text: 'dev shared draft' },
    'pages/blog/drafts/draft-shared.json.extra': { text: 'prefix match is not a grant' },
    'pages/blog/versions/3.json': { text: 'selected dev revision' },
    'conversations/alice/index.json': { title: 'private conversation' },
    'notes.json': { text: 'private notes' },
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

describe('a preview content capability (native manifest + immutable blobs)', () => {
  it('reads the selected immutable blob without granting any other draft or private document', async () => {
    const { reader } = fixture();
    expect(await (await reader.get(selectedDraftBlob.key)).json()).toEqual({ text: 'explicitly shared draft' });
    expect((await reader.conditionalGet(selectedDraftBlob.key, 'etag')).status).toBe(304);
    for (const key of [otherDraftBlob.key, devDraftKey, 'notes.json', 'conversations/alice/index.json']) {
      expect((await reader.get(key)).status).toBe(404);
      expect((await reader.conditionalGet(key, 'etag')).status).toBe(404);
    }
  });

  it('serves published prefabs referenced by manifest without exposing unreferenced drafts', async () => {
    const { reader } = fixture();
    expect(await (await reader.get(cardBlob.key)).json()).toEqual({ root: { id: 'published card' } });
    expect((await reader.get(otherDraftBlob.key)).status).toBe(404);
  });

  it('lists only the exact selected key alongside manifest-visible entries', async () => {
    const { reader } = fixture(devDraftKey);
    expect((await reader.list('pages/blog/drafts/')).map(({ key }) => key)).toEqual([devDraftKey]);
    expect(await reader.list('conversations/')).toEqual([]);
  });

  it('supports dev revision keys and rejects arbitrary non-blob keys and writes', async () => {
    const { reader, raw } = fixture('pages/blog/versions/3.json');
    expect((await reader.get('pages/blog/versions/3.json')).status).toBe(200);
    expect((await reader.get(selectedDraftBlob.key)).status).toBe(404);
    expect(() => new PreviewContentCapability(raw, 'notes.json')).toThrow(/one draft or revision/);
    expect(() => new PreviewContentCapability(raw, 'blobs/not-a-sha.json')).toThrow(CapabilityError);
    expect(() => reader.put('pages/blog/versions/3.json', '{}')).toThrow(/read-only/);
    expect(() => reader.delete('pages/blog/versions/3.json')).toThrow(/read-only/);
  });
});
