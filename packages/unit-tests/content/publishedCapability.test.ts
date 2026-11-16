import { describe, expect, it } from 'vitest';
import { PublishedContentCapability } from '../../content/src/publishedCapability';
import { CapabilityError } from '../../stores/src/capability';
import type { IStoreCapability } from '../../stores/src/stores';

function fixture() {
  const documents: Record<string, unknown> = {
    'config.json': { namespace: 'example' },
    'generation.json': { id: 'generation' },
    'notes.json': { text: 'private notes' },
    'conversations/alice/index.json': { title: 'private conversation' },
    'pages/published/%2F~home~2': {},
    'pages/home/page.json': { scopeId: 'blog', accessVersion: 4, live: 2, versions: { 1: 'archived', 2: 'published' }, labels: { 2: 'internal publish note' } },
    'pages/home/versions/1.json': { id: 'old-public' },
    'pages/home/versions/2.json': { id: 'home' },
    'pages/home/versions/3.json': { text: 'unpublished orphan' },
    'pages/home/drafts/draft-secret.json': { text: 'private draft' },
    'prefabs/hidden/prefab.json': { live: null, versions: {} },
    'prefabs/card/prefab.json': { live: 1, versions: { 1: 'published' }, type: 'unit' },
    'prefabs/card/versions/1.json': { root: { id: 'card' } },
  };
  const calls: string[] = [];
  const failures = new Map<string, number>();
  const raw: IStoreCapability = {
    get: (key) => {
      calls.push(`get ${key}`);
      return Promise.resolve(failures.has(key) ? new Response(null, { status: failures.get(key) })
        : key in documents ? Response.json(documents[key], { headers: { etag: 'raw-etag' } }) : new Response(null, { status: 404 }));
    },
    conditionalGet: (key) => {
      calls.push(`cget ${key}`);
      return Promise.resolve(new Response(null, { status: 304, headers: { etag: 'raw-etag' } }));
    },
    list: (prefix) => {
      calls.push(`list ${prefix}`);
      return Promise.resolve(Object.keys(documents).filter((key) => key.startsWith(prefix)).map((key) => ({ key, size: 99, etag: 'raw-etag' })));
    },
    put: () => {
      throw new Error('A public write reached the store');
    },
    delete: () => {
      throw new Error('A public deletion reached the store');
    },
  };
  return { reader: new PublishedContentCapability(raw), raw, documents, calls, failures };
}

describe('public content capabilities', () => {
  it('hides notes, conversations, tasks, secrets and drafts without reading their bodies', async () => {
    const { reader, calls } = fixture();
    for (const key of ['notes.json', 'conversations/alice/index.json', 'task.json', 'secrets/root.json', 'pages/home/drafts/draft-secret.json', 'unknown.json']) {
      expect((await reader.get(key)).status).toBe(404);
      expect((await reader.conditionalGet(key, 'raw-etag')).status).toBe(404);
    }
    expect(calls).toEqual([]);
    expect(await reader.list('conversations/')).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('projects live metadata without scope details, archived labels or editor fields', async () => {
    const { reader } = fixture();
    const response = await reader.get('pages/home/page.json');
    expect(await response.json()).toEqual({ live: 2, versions: { 2: 'published' } });
    expect(response.headers.get('etag')).toBeNull();
    expect(await (await reader.get('prefabs/card/prefab.json')).json()).toEqual({ live: 1, versions: { 1: 'published' }, type: 'unit' });
    const conditional = await reader.conditionalGet('pages/home/page.json', 'raw-etag');
    expect(conditional.status, 'the raw object cannot validate a different projection').toBe(200);
  });

  it('serves published and archived versions but never trusts an unrecorded version object', async () => {
    const { reader, calls } = fixture();
    expect(await (await reader.get('pages/home/versions/2.json')).json()).toEqual({ id: 'home' });
    expect(await (await reader.get('pages/home/versions/1.json')).json()).toEqual({ id: 'old-public' });
    calls.length = 0;
    expect((await reader.get('pages/home/versions/3.json')).status).toBe(404);
    expect(calls).toEqual(['get pages/home/page.json']);
    expect((await reader.get('pages/missing/versions/1.json')).status).toBe(404);
    expect((await reader.get('prefabs/hidden/prefab.json')).status).toBe(404);
  });

  it('filters a broad listing before returning its entries and metadata validators', async () => {
    const { reader } = fixture();
    const entries = await reader.list('');
    const keys = entries.map(({ key }) => key);
    expect(keys).toContain('pages/published/%2F~home~2');
    expect(keys).toContain('pages/home/versions/1.json');
    expect(keys).toContain('pages/home/versions/2.json');
    expect(keys).not.toContain('pages/home/versions/3.json');
    expect(keys).not.toContain('prefabs/hidden/prefab.json');
    expect(keys.some((key) => key.startsWith('conversations/') || key.includes('/drafts/') || key === 'notes.json')).toBe(false);
    expect(entries.find(({ key }) => key === 'pages/home/page.json')).toEqual({ key: 'pages/home/page.json', size: 0, etag: '' });
  });

  it('keeps route listings to one store call and preserves conditional generation reads', async () => {
    const { reader, calls } = fixture();
    expect(await reader.list('pages/published/')).toHaveLength(1);
    expect(calls).toEqual(['list pages/published/']);
    expect((await reader.conditionalGet('generation.json', 'raw-etag')).status).toBe(304);
    expect(calls.at(-1)).toBe('cget generation.json');
  });

  it('does not confuse unavailable metadata with a published document or cache the failure', async () => {
    const { reader, failures } = fixture();
    failures.set('pages/home/page.json', 503);
    await expect(reader.get('pages/home/versions/2.json')).rejects.toBeInstanceOf(CapabilityError);
    failures.clear();
    expect((await reader.get('pages/home/versions/2.json')).status).toBe(200);
  });

  it('rejects inconsistent publication metadata instead of exposing a version by one field alone', async () => {
    const { reader, documents } = fixture();
    documents['pages/home/page.json'] = { live: null, versions: { 2: 'published' } };
    expect((await reader.get('pages/home/versions/2.json')).status).toBe(404);
    documents['pages/home/page.json'] = { live: 2, versions: { 2: 'draft' } };
    expect((await reader.get('pages/home/versions/2.json')).status).toBe(404);
  });

  it('does not disclose malformed metadata text in a parser error', async () => {
    const { raw } = fixture();
    const reader = new PublishedContentCapability({ ...raw, get: () => Promise.resolve(new Response('private malformed metadata')) });
    const response = await reader.get('pages/home/versions/2.json');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  it('rejects unsafe keys and all writes before using the underlying store', async () => {
    const { reader, calls } = fixture();
    await expect(reader.get('pages/../../notes.json')).rejects.toBeInstanceOf(CapabilityError);
    await expect(reader.list('../')).rejects.toBeInstanceOf(CapabilityError);
    expect(() => reader.put('config.json', '{}')).toThrow(/read-only/);
    expect(() => reader.delete('config.json')).toThrow(/read-only/);
    expect(calls).toEqual([]);
  });
});
