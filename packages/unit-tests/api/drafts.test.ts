// A tile palette's DRAFTS: builds that are no release, numbered, in a pool of the last ten. What is
// pinned: a draft is written a folder down (`drafts/<n>/`, its catalogs last) and never into the
// palette's own catalogs; numbers only grow, two at once take two; the eleventh takes the oldest's
// place, its files gone; a draft at or below what is released is refused.
import { describe, expect, it } from 'vitest';
import { addDraft, DraftRefused, draftsOf, POOL_SIZE } from '../../../apps/api/tiles/code/drafts';
import type { IDraftStore } from '../../../apps/api/tiles/code/drafts';

/** an object store as R2 answers: ETags, conditional writes, listings */
function store(initial: Record<string, string> = {}) {
  const objects = new Map<string, { body: string | Uint8Array; etag: string; meta: Record<string, unknown> }>();
  let tag = 0;
  const put = (key: string, body: string | Uint8Array, meta: Record<string, unknown> = {}) => objects.set(key, { body, etag: `"e${++tag}"`, meta });
  for (const [key, body] of Object.entries(initial)) put(key, body);
  const writes: string[] = [];
  let race: (() => void) | null = null;
  const handle: IDraftStore = {
    get: (key) => {
      const held = objects.get(key);
      return Promise.resolve(held ? new Response(held.body as BodyInit, { headers: { etag: `W/${held.etag}` } }) : new Response('NoSuchKey', { status: 404 }));
    },
    put: (key, body, meta = {}) => {
      if (race && key === 'drafts/pool.json') {
        const run = race;
        race = null;
        run();
      }
      const held = objects.get(key);
      if ((meta.ifMatch && held?.etag !== meta.ifMatch) || (meta.ifNoneMatch === '*' && held)) return Promise.resolve(new Response(null, { status: 412 }));
      put(key, body, meta);
      writes.push(key);
      return Promise.resolve(new Response(null, { status: 200 }));
    },
    delete: (key) => {
      objects.delete(key);
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    list: (prefix) => Promise.resolve([...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key }))),
  };
  return {
    handle,
    objects,
    writes,
    /** another writer's pool lands between this one's read and its write */
    raceOnce: (pool: unknown) => {
      race = () => put('drafts/pool.json', JSON.stringify(pool));
    },
  };
}

const catalog = (version: string) => [
  { id: `_ns_acme_t_distribution_n_acme_v_${version.replace(/\./g, '_')}`, reference: { type: 'distribution', namespace: 'acme', version } },
  { id: `_ns_acme_t_component_n_card_v_${version.replace(/\./g, '_')}`, reference: { type: 'component', namespace: 'acme', name: 'card', version } },
];

const buildAt = (version: string) => {
  const files = { public: { 'modules.json': JSON.stringify(catalog(version)), 'modules/card/card.js': 'card' }, private: { 'modules.json': '[]' } };
  return {
    catalogs: { public: catalog(version), private: [] },
    files: { public: Object.keys(files.public), private: Object.keys(files.private) },
    read: (side: 'public' | 'private', key: string) => Promise.resolve(new TextEncoder().encode((files[side] as Record<string, string>)[key])),
  };
};

const contentTypeOf = (key: string) => (key.endsWith('.json') ? 'application/json' : 'text/javascript');
const options = { contentTypeOf, now: new Date('2026-10-31T10:00:00Z') };

describe('a palette\'s drafts', () => {
  it('a draft is written a folder down, its catalogs last — the palette\'s own catalogs untouched', async () => {
    const pub = store({ 'modules.json': JSON.stringify(catalog('0.0.1')) });
    const priv = store();
    const made = await addDraft({ public: pub.handle, private: priv.handle }, 'acme', buildAt('0.0.2'), { by: { login: 'octocat' }, provenance: { snapshot: 7 } }, options);
    expect(made).toEqual({ draft: { n: 1, version: '0.0.2', at: '2026-10-31T10:00:00.000Z', by: { login: 'octocat' }, provenance: { snapshot: 7 }, blocks: ['card'] }, evicted: [] });
    expect(pub.writes).toEqual(['drafts/1/modules/card/card.js', 'drafts/1/modules.json', 'drafts/pool.json']);
    expect(JSON.parse(pub.objects.get('drafts/pool.json')!.body as string), 'what the workbench reads: no who, no from where').toEqual({ drafts: [{ n: 1, version: '0.0.2', at: '2026-10-31T10:00:00.000Z', blocks: ['card'] }] });
    expect(pub.objects.get('drafts/1/modules.json')?.meta).toMatchObject({ contentType: 'application/json', cacheControl: expect.stringContaining('immutable') as string });
    expect(JSON.parse(pub.objects.get('modules.json')!.body as string)).toEqual(catalog('0.0.1'));
    expect(priv.writes).toEqual(['drafts/pool.json', 'drafts/1/modules.json']);
    expect(await draftsOf(priv.handle)).toMatchObject([{ n: 1, version: '0.0.2' }]);
  });

  it('a draft says what it is for — one line, not too long — in the pool and its public copy', async () => {
    const pub = store();
    const priv = store();
    const made = await addDraft({ public: pub.handle, private: priv.handle }, 'acme', buildAt('0.0.1'), { by: null, provenance: { note: `green booking title\nand more ${'x'.repeat(200)}` } }, options);
    expect(made.draft.note).toBe('green booking title');
    expect(JSON.parse(pub.objects.get('drafts/pool.json')!.body as string).drafts[0].note).toBe('green booking title');
  });

  it('the eleventh takes the oldest\'s place, its files gone', async () => {
    const pub = store();
    const priv = store();
    const stores = { public: pub.handle, private: priv.handle };
    for (let i = 0; i < POOL_SIZE; i++) await addDraft(stores, 'acme', buildAt('0.0.1'), { by: null, provenance: {} }, options);
    const made = await addDraft(stores, 'acme', buildAt('0.0.1'), { by: null, provenance: {} }, options);
    expect(made).toMatchObject({ draft: { n: 11 }, evicted: [1] });
    expect((await draftsOf(priv.handle)).map((d) => d.n)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    expect([...pub.objects.keys()].some((key) => key.startsWith('drafts/1/'))).toBe(false);
    expect([...priv.objects.keys()].some((key) => key.startsWith('drafts/1/'))).toBe(false);
    expect(pub.objects.has('drafts/2/modules.json')).toBe(true);
  });

  it('two at once take two numbers', async () => {
    const pub = store();
    const priv = store();
    const stores = { public: pub.handle, private: priv.handle };
    // another draft takes number 1 between this one's read of the pool and its write
    priv.raceOnce({ drafts: [{ n: 1, version: '0.0.1', at: '2026-10-31T09:59:59.000Z', by: 'other', provenance: {}, blocks: ['card'] }] });
    const made = await addDraft(stores, 'acme', buildAt('0.0.1'), { by: 'me', provenance: {} }, options);
    expect(made.draft.n).toBe(2);
    expect((await draftsOf(priv.handle)).map((d) => [d.n, d.by])).toEqual([[2, 'me'], [1, 'other']]);
  });

  it('a draft at or below the released version is refused — it would show nothing new', async () => {
    const pub = store({ 'modules.json': JSON.stringify(catalog('0.0.2')) });
    const priv = store();
    await expect(addDraft({ public: pub.handle, private: priv.handle }, 'acme', buildAt('0.0.2'), { by: null, provenance: {} }, options)).rejects.toThrow(DraftRefused);
    await expect(addDraft({ public: pub.handle, private: priv.handle }, 'acme', buildAt('0.0.1'), { by: null, provenance: {} }, options)).rejects.toThrow('a draft is built at the next version');
    expect(priv.writes).toEqual([]);
  });
});
