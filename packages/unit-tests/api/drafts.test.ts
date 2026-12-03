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
    expect(priv.writes).toEqual(['drafts/pool.json', 'drafts/acme/pr-42-v1/manifest.json']);
    expect(await DraftPoolManager.listFrom(priv.handle, 'acme')).toMatchObject([{ id: 'pr-42-v1', pkg: 'acme', channel: 'pr-42', revision: 1, version: '0.0.2' }]);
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
    expect((await DraftPoolManager.listFrom(priv.handle, 'acme')).map((d) => d.id)).toEqual(['pr-42-v2', 'agent-john-v1']);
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
    const pub = store();
    const priv = store();
    const manager = new DraftPoolManager({ public: pub.handle, private: priv.handle });
    priv.raceOnce({
      drafts: [{
        id: 'pr-42-v1',
        pkg: 'acme',
        channel: 'pr-42',
        revision: 1,
        version: '0.0.1',
        at: '2026-10-31T09:59:59.000Z',
        by: 'other',
        source: 'github-pr',
        provenance: {},
        blocks: ['card'],
      }],
      revisions: { 'acme:pr-42': 1 },
    });
    const made = await manager.publish({ brand: 'acme', build: buildAt('0.0.1'), record: { by: 'me', provenance: { channel: 'pr-42', source: 'github-pr' } }, ...options });
    expect(made.draft.id).toBe('pr-42-v2');
    expect(made.replaced).toBe('pr-42-v1');
    expect((await DraftPoolManager.listFrom(priv.handle, 'acme')).map((d) => [d.id, d.by])).toEqual([['pr-42-v2', 'me']]);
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
    expect((await manager.list()).map((d) => d.id)).toEqual(['pr-99-v1']);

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
    await expect(DraftPoolManager.listFrom(failingStore)).rejects.toThrow(ApiDraftError);
    try {
      await DraftPoolManager.listFrom(failingStore);
    } catch (caught) {
      expect(AppError.isAppError<ApiDraftError>(caught, 'API_DRAFT_ERROR')).toBe(true);
      if (AppError.isAppError<ApiDraftError>(caught, 'API_DRAFT_ERROR')) {
        expect(caught.status).toBe(503);
        expect(caught.exposure).toBe('internal');
      }
    }
  });
});
