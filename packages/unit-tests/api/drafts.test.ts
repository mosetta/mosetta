// A tile palette's DRAFTS: named channel builds (`pr-42-v1/v2`, `agent-john-v1`) with metadata,
// immutable folders per revision, automatic removal of the channel's previous revision and pool
// tail on every publish.
import { describe, expect, it } from 'vitest';
import { AppError } from '@mosetta/core';
import { ApiDraftError, DraftPolicy, DraftPoolManager, DraftRefused } from '../../../apps/api/tiles/code/drafts';
import type { IDraftStore } from '../../../apps/api/tiles/code/drafts';

/** an object store as R2 answers: ETags, conditional writes, listings */
function store(initial: Record<string, string> = {}) {
  const objects = new Map<string, { body: string | Uint8Array; etag: string; meta: Record<string, unknown> }>();
  let tag = 0;
  const put = (key: string, body: string | Uint8Array, meta: Record<string, unknown> = {}) => objects.set(key, { body, etag: `"e${++tag}"`, meta });
  for (const [key, body] of Object.entries(initial)) put(key, body);
  const writes: string[] = [];
  let race: (() => void) | null = null;
  let gate: (() => Promise<Response | undefined>) | undefined;
  const handle: IDraftStore = {
    get: (key) => {
      const held = objects.get(key);
      return Promise.resolve(held ? new Response(held.body as BodyInit, { headers: { etag: `W/${held.etag}` } }) : new Response('NoSuchKey', { status: 404 }));
    },
    put: async (key, body, meta = {}) => {
      if (gate && key === 'drafts/pool.json') {
        const run = gate;
        gate = undefined;
        const failure = await run();
        if (failure) return failure;
      }
      if (race && key === 'drafts/acme/revisions.json') {
        const run = race;
        race = null;
        run();
      }
      const held = objects.get(key);
      if ((meta.ifMatch && held?.etag !== meta.ifMatch) || (meta.ifNoneMatch === '*' && held)) return new Response(null, { status: 412 });
      put(key, body, meta);
      writes.push(key);
      return new Response(null, { status: 200 });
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
      race = () => put('drafts/acme/revisions.json', JSON.stringify(pool));
    },
    beforeNextPoolWrite: (hook: () => Promise<Response | undefined>) => {
      gate = hook;
    },
  };
}

const catalog = (version: string) => [
  { id: `acme@${version}/__palette__/distribution`, reference: { type: 'distribution', namespace: 'acme', version } },
  { id: `acme@${version}/card/component`, reference: { type: 'component', namespace: 'acme', name: 'card', version } },
];

const buildAt = (version: string) => {
  const files = {
    public: {
      'index.json': JSON.stringify({ version: 1, palettes: { acme: { latest: version, versions: [version] } } }),
      [`acme@${version}/manifest.json`]: JSON.stringify({ version: 1, pkg: 'acme', release: version, entities: catalog(version) }),
      [`acme@${version}/card/card.component.js`]: 'card',
    },
    private: {
      'index.json': JSON.stringify({ version: 1, palettes: {} }),
    },
  };
  return {
    catalogs: { public: catalog(version), private: [] },
    files: { public: Object.keys(files.public), private: Object.keys(files.private) },
    read: (side: 'public' | 'private', key: string) => Promise.resolve(new TextEncoder().encode((files[side] as Record<string, string>)[key])),
  };
};

const contentTypeOf = (key: string) => (key.endsWith('.json') ? 'application/json' : 'text/javascript');
const options = { contentTypeOf, now: new Date('2026-10-31T10:00:00Z') };

describe('a palette\'s draft channels', () => {
  it('writes a channel revision to drafts/<pkg>/<channel>-v1/, manifest.json last, keeping main index.json untouched', async () => {
    const releasedIndex = { version: 1, palettes: { acme: { latest: '0.0.1', versions: ['0.0.1'] } } };
    const pub = store({ 'index.json': JSON.stringify(releasedIndex) });
    const priv = store();
    const made = await new DraftPoolManager({ public: pub.handle, private: priv.handle }).publish({
      brand: 'acme',
      build: buildAt('0.0.2'),
      record: {
        by: { login: 'octocat' },
        provenance: {
          channel: 'pr-42',
          source: 'github-pr',
          title: 'Fix hero spacing',
          url: 'https://github.com/acme/web/pull/42',
          branch: 'feat/hero',
          actor: 'octocat',
        },
      },
      ...options,
    });
    expect(made).toEqual({
      draft: {
        id: 'pr-42-v1',
        pkg: 'acme',
        channel: 'pr-42',
        revision: 1,
        version: '0.0.2',
        at: '2026-10-31T10:00:00.000Z',
        by: { login: 'octocat' },
        source: 'github-pr',
        title: 'Fix hero spacing',
        url: 'https://github.com/acme/web/pull/42',
        branch: 'feat/hero',
        actor: 'octocat',
        provenance: {
          channel: 'pr-42',
          source: 'github-pr',
          title: 'Fix hero spacing',
          url: 'https://github.com/acme/web/pull/42',
          branch: 'feat/hero',
          actor: 'octocat',
        },
        blocks: ['card'],
      },
      evicted: [],
    });
    expect(pub.writes).toEqual(['drafts/acme/pr-42-v1/acme@0.0.2/card/card.component.js', 'drafts/acme/pr-42-v1/manifest.json', 'drafts/pool.json']);
    expect(JSON.parse(pub.objects.get('drafts/pool.json')!.body as string)).toEqual({
      generations: { acme: expect.any(String) as string },
      drafts: [{
        id: 'pr-42-v1',
        pkg: 'acme',
        channel: 'pr-42',
        revision: 1,
        version: '0.0.2',
        at: '2026-10-31T10:00:00.000Z',
        source: 'github-pr',
        title: 'Fix hero spacing',
        url: 'https://github.com/acme/web/pull/42',
        branch: 'feat/hero',
        actor: 'octocat',
        blocks: ['card'],
      }],
    });
    expect(pub.objects.get('drafts/acme/pr-42-v1/manifest.json')?.meta).toMatchObject({ contentType: 'application/json; charset=utf-8', cacheControl: expect.stringContaining('immutable') as string });
    expect(JSON.parse(pub.objects.get('index.json')!.body as string)).toEqual(releasedIndex);
    expect(priv.writes).toEqual(['drafts/acme/revisions.json', 'drafts/acme/pr-42-v1/manifest.json', expect.stringMatching(/^drafts\/acme\/pool-[0-9a-f-]+\.json$/) as string]);
    expect(await new DraftPoolManager({ public: pub.handle, private: priv.handle }).list('acme')).toMatchObject([
      { id: 'pr-42-v1', pkg: 'acme', channel: 'pr-42', revision: 1, version: '0.0.2', by: { login: 'octocat' } },
    ]);
  });

  it('replaces the previous revision of the same channel without evicting other channels', async () => {
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-42', source: 'github-pr' } }, contentTypeOf, now: new Date('2026-10-31T10:00:00Z') });
    await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'agent-john', source: 'agent' } }, contentTypeOf, now: new Date('2026-10-31T10:01:00Z') });
    const v2 = await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-42', source: 'github-pr' } }, contentTypeOf, now: new Date('2026-10-31T10:02:00Z') });
    expect(v2).toMatchObject({ draft: { id: 'pr-42-v2', pkg: 'acme', channel: 'pr-42', revision: 2 }, replaced: 'pr-42-v1', evicted: [] });
    expect([...pub.objects.keys()].some((k) => k.startsWith('drafts/acme/pr-42-v1/'))).toBe(false);
    expect([...priv.objects.keys()].some((k) => k.startsWith('drafts/acme/pr-42-v1/'))).toBe(false);
    expect(pub.objects.has('drafts/acme/pr-42-v2/manifest.json')).toBe(true);
    expect(pub.objects.has('drafts/acme/agent-john-v1/manifest.json')).toBe(true);
    expect((await manager.list('acme')).map((d) => d.id)).toEqual(['pr-42-v2', 'agent-john-v1']);
  });

  it('automatically removes tail channels beyond poolSize and never reuses evicted revision folders', async () => {
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-1' } }, contentTypeOf, poolSize: 2, now: new Date('2026-10-31T10:00:00Z') });
    await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-2' } }, contentTypeOf, poolSize: 2, now: new Date('2026-10-31T10:01:00Z') });
    const third = await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-3' } }, contentTypeOf, poolSize: 2, now: new Date('2026-10-31T10:02:00Z') });
    expect(third).toMatchObject({ draft: { id: 'pr-3-v1' }, evicted: ['pr-1-v1'] });
    expect([...pub.objects.keys()].some((k) => k.startsWith('drafts/acme/pr-1-v1/'))).toBe(false);
    expect([...priv.objects.keys()].some((k) => k.startsWith('drafts/acme/pr-1-v1/'))).toBe(false);
    // Recreating evicted channel `pr-1` advances monotonically to `pr-1-v2` so immutable CDN cache is never stale.
    const recreated = await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: { channel: 'pr-1' } }, contentTypeOf, poolSize: 2, now: new Date('2026-10-31T10:03:00Z') });
    expect(recreated).toMatchObject({ draft: { id: 'pr-1-v2', revision: 2 }, evicted: ['pr-2-v1'] });
  });

  it('sanitizes note and rejects non-https URLs in metadata', async () => {
    const pub = store();
    const priv = store();
    const made = await new DraftPoolManager({ public: pub.handle, private: priv.handle }).publish({
      brand: 'acme',
      build: buildAt('0.0.1'),
      record: { by: null, provenance: { channel: 'MR !17 / Fix', url: 'javascript:alert(1)', note: `green booking title\nand more ${'x'.repeat(200)}` } },
      ...options,
    });
    expect(made.draft.channel).toBe('mr-17-fix');
    expect(made.draft.id).toBe('mr-17-fix-v1');
    expect(made.draft.url).toBeUndefined();
    expect(made.draft.note).toBe('green booking title');
    expect(DraftPolicy.normalizeChannel('  Feat/My_Branch!  ')).toBe('feat-my-branch');
  });

  it('retries cleanly on concurrent pool updates (CAS 412)', async () => {
    const previous = {
      id: 'pr-42-v1',
      pkg: 'acme',
      channel: 'pr-42',
      revision: 1,
      version: '0.0.1',
      at: '2026-10-31T09:59:59.000Z',
      source: 'github-pr',
      blocks: ['card'],
    };
    const pub = store({ 'drafts/pool.json': JSON.stringify({ drafts: [previous] }) });
    const priv = store({ 'drafts/pool.json': JSON.stringify({ drafts: [{ ...previous, by: 'other', provenance: {} }] }) });
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    priv.raceOnce({
      revisions: { 'pr-42': 1 },
    });
    const made = await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: 'me', provenance: { channel: 'pr-42', source: 'github-pr' } }, ...options });
    expect(made.draft.id).toBe('pr-42-v2');
    expect(made.replaced).toBe('pr-42-v1');
    expect((await manager.list('acme')).map((d) => [d.id, d.by])).toEqual([['pr-42-v2', 'me']]);
  });

  it('keeps both completed channels when the first public pool writer arrives last', async () => {
    const pub = store();
    const priv = store();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<undefined>();
    pub.beforeNextPoolWrite(() => {
      entered.resolve();
      return resume.promise;
    });
    const publish = (channel: string) => new DraftPoolManager({ public: pub.handle, private: priv.handle }).publish({
      brand: 'acme', build: buildAt('0.0.1'), record: { by: channel, provenance: { channel } }, ...options,
    });
    const first = publish('pr-1');
    await entered.promise;
    const listPublic = async () => {
      const { drafts } = await (await pub.handle.get('drafts/pool.json')).json() as { drafts: { id: string }[] };
      return drafts.map((draft) => draft.id).sort();
    };
    try {
      expect((await publish('pr-2')).draft.id).toBe('pr-2-v1');
      expect(await listPublic()).toEqual(['pr-2-v1']);
    } finally {
      resume.resolve(undefined);
      await first;
    }
    expect(await listPublic()).toEqual(['pr-1-v1', 'pr-2-v1']);
  });

  it('keeps the previous complete build visible when a public pool update fails', async () => {
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    const publication = {
      brand: 'acme', build: buildAt('0.0.1'), record: { by: 'author', provenance: { channel: 'pr-1' } }, ...options,
    };
    await manager.publish(publication);
    pub.beforeNextPoolWrite(() => Promise.resolve(new Response(null, { status: 503 })));
    await expect(manager.publish(publication)).rejects.toThrow(ApiDraftError);
    expect(await manager.list('acme')).toMatchObject([{ id: 'pr-1-v1', by: 'author' }]);
    expect(pub.objects.has('drafts/acme/pr-1-v1/manifest.json')).toBe(true);
    expect((await manager.publish(publication)).draft.id).toBe('pr-1-v3');
    expect(await manager.list('acme')).toMatchObject([{ id: 'pr-1-v3', by: 'author' }]);
  });

  it('keeps public and private readers on the committed pool when its write response is lost', async () => {
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({
      private: priv.handle,
      public: {
        ...pub.handle,
        async put(key, body, meta) {
          const res = await pub.handle.put(key, body, meta);
          if (key === 'drafts/pool.json' && res.ok) throw new Error('lost response');
          return res;
        },
      },
    });
    const publication = {
      brand: 'acme', build: buildAt('0.0.1'), record: { by: 'author', provenance: { channel: 'pr-1' } }, ...options,
    };
    await expect(manager.publish(publication)).rejects.toThrow('lost response');
    const fresh = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    expect(await fresh.list('acme')).toMatchObject([{ id: 'pr-1-v1', by: 'author' }]);
    expect(await (await pub.handle.get('drafts/pool.json')).json()).toMatchObject({ drafts: [{ id: 'pr-1-v1' }] });
    expect((await fresh.publish(publication)).replaced).toBe('pr-1-v1');
    expect(await fresh.list('acme')).toMatchObject([{ id: 'pr-1-v2', by: 'author' }]);
  });

  it('never restores an older revision after a newer revision of its channel was evicted', async () => {
    const pub = store();
    const priv = store();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<undefined>();
    pub.beforeNextPoolWrite(() => {
      entered.resolve();
      return resume.promise;
    });
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    const publish = (channel: string, minute: number) => manager.publish({
      ...options,
      brand: 'acme',
      build: buildAt('0.0.1'),
      record: { by: channel, provenance: { channel } },
      now: new Date(Date.UTC(2026, 9, 31, 10, minute)),
      poolSize: 1,
    });
    const first = publish('pr-1', 0);
    await Promise.race([entered.promise, first]);
    const settled = expect(first).rejects.toThrow(DraftRefused);
    try {
      expect((await publish('pr-1', 1)).draft.id).toBe('pr-1-v2');
      expect((await publish('pr-2', 2)).evicted).toEqual(['pr-1-v2']);
    } finally {
      resume.resolve(undefined);
      await settled;
    }
    expect(await manager.list('acme')).toMatchObject([{ id: 'pr-2-v1' }]);
  });

  it('updates different palettes in the same public pool with access only to their own private records', async () => {
    const pub = store();
    const priv = store();
    const publish = async (brand: string) => {
      const scoped: IDraftStore = {
        ...priv.handle,
        get: (key) => key === 'drafts/pool.json' || key.startsWith(`drafts/${brand}/`)
          ? priv.handle.get(key)
          : Promise.reject(new Error('private data belongs to another palette')),
      };
      const manager = new DraftPoolManager({ public: pub.handle, private: scoped });
      await manager.publish({
        ...options,
        brand,
        build: {
          catalogs: { public: [{ reference: { namespace: brand, type: 'distribution', version: '1.0.0' } }], private: [] },
          files: { public: [], private: [] },
          read: () => Promise.resolve(null),
        },
        record: { by: brand, provenance: { channel: 'pr-1' } },
      });
      return manager;
    };
    const [acme, other] = await Promise.all([publish('acme'), publish('@other/ui')]);
    expect(await acme.list('acme')).toMatchObject([{ by: 'acme' }]);
    expect(await other.list('@other/ui')).toMatchObject([{ by: '@other/ui' }]);
    const body = await (await pub.handle.get('drafts/pool.json')).json() as { drafts: { pkg: string; by?: unknown }[] };
    expect(body.drafts.map((draft) => draft.pkg).sort()).toEqual(['@other/ui', 'acme']);
    expect(body.drafts.some((draft) => draft.by !== undefined)).toBe(false);
  });

  it('refuses a draft at or below the released version', async () => {
    const pub = store({ 'index.json': JSON.stringify({ version: 1, palettes: { acme: { latest: '0.0.2', versions: ['0.0.2'] } } }) });
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    await expect(manager.publish({ brand: 'acme', build: buildAt('0.0.2'), record: { by: null, provenance: {} }, ...options })).rejects.toThrow(DraftRefused);
    await expect(manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: null, provenance: {} }, ...options })).rejects.toThrow('a draft is built at the next version');
    expect(priv.writes).toEqual([]);
  });

  it('exposes DraftPoolManager, DraftPolicy, DraftRefused (AppError) and ApiDraftError', async () => {
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    expect(DraftPolicy.normalizeChannel('  PR #99  ')).toBe('pr-99');

    const result = await manager.publish({
      brand: 'acme',
      build: buildAt('0.0.1'),
      record: { by: { login: 'dev' }, provenance: { channel: 'pr-99', source: 'github-pr' } },
      ...options,
    });
    expect(result.draft.id).toBe('pr-99-v1');
    expect((await manager.list('acme')).map((d) => d.id)).toEqual(['pr-99-v1']);

    const refused = new DraftRefused('bad draft');
    expect(AppError.isAppError<DraftRefused>(refused, 'DRAFT_REFUSED')).toBe(true);
    expect(refused.status).toBe(409);
    expect(refused.exposure).toBe('public');

    const failingStore: IDraftStore = {
      get: () => Promise.resolve(new Response('boom', { status: 503 })),
      put: () => Promise.resolve(new Response('boom', { status: 503 })),
      delete: () => Promise.resolve(new Response(null, { status: 204 })),
      list: () => Promise.resolve([]),
    };
    const failing = new DraftPoolManager({ public: failingStore, private: failingStore });
    await expect(failing.list('acme')).rejects.toThrow(ApiDraftError);
    try {
      await failing.list('acme');
    } catch (caught) {
      expect(AppError.isAppError<ApiDraftError>(caught, 'API_DRAFT_ERROR')).toBe(true);
      if (AppError.isAppError<ApiDraftError>(caught, 'API_DRAFT_ERROR')) {
        expect(caught.status).toBe(503);
        expect(caught.exposure).toBe('internal');
      }
    }
  });
});
