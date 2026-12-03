// A site's code from several sources: one catalog merged from every source's, conflicts decided by
// the composition (a namespace — one source; a package — the first that has it), an action run only
// when a private catalog of the site names it, and boot links at the base of the entity's source.
import { describe, expect, it } from 'vitest';
import { mergeTileHosts, brandOfId } from '../src/tileHosts';
import type { ITileHostDescriptors } from '../src/tileHosts';
import { actionLineInstruction, siteLineInstruction } from '../src/siteComposition';
import type { IFactoryTileDescriptor } from '../src/siteComposition';
import { tileDescriptorsOf, collectBrowserBoot, graphOf } from '../src/scriptEntries';
import type { ITileDescriptor } from '../src/scriptEntries';

const ROOT = '@mosetta/editor@0.0.1/page/component';
const ROOT_SCRIPT = '@mosetta/editor@0.0.1/page/script';
const TEXT = '@mosetta/ui@0.0.1/text/component';
const CARD = 'acme@1.0.0/card/component';
const CARD_ACTION = 'acme@1.0.0/cards/server';
const DAYJS = 'deps/dayjs@1.0.0';
const LODASH = 'deps/lodash@4.0.0';
const SHOP = 'project/p1/shop';
const OTHER = 'project/p1/other';

const part = (key: string, pub: ITileDescriptor[], priv: ITileDescriptor[] = []): ITileHostDescriptors => ({ key, public: pub, private: priv });

describe('brandOfId', () => {
  it('the namespace an id names, or null', () => {
    expect(brandOfId(CARD)).toBe('acme');
    expect(brandOfId(DAYJS)).toBe('package');
    expect(brandOfId('styles.css')).toBeNull();
  });
});

describe('mergeTileHosts: one catalog of every source', () => {
  it('every entity once; one of a source past the host carries its key, the host\'s none', () => {
    const merged = mergeTileHosts([
      part('host', [{ id: ROOT }, { id: TEXT }]),
      part(SHOP, [{ id: CARD, dependencies: [DAYJS], integrity: 'sha256-c' }, { id: DAYJS, integrity: 'sha384-d' }], [{ id: CARD_ACTION, integrity: 'sha256-a' }]),
    ]);
    expect(merged.public.entities).toEqual([{ id: ROOT }, { id: TEXT }, { id: CARD, dependencies: [DAYJS], integrity: 'sha256-c', provider: SHOP }, { id: DAYJS, integrity: 'sha384-d', provider: SHOP }]);
    expect(merged.private.entities).toEqual([{ id: CARD_ACTION, integrity: 'sha256-a', provider: SHOP }]);
    expect(merged.private.tileHostOf.get(CARD_ACTION)).toBe(SHOP);
    expect(merged.public.tileHostOf.get(TEXT)).toBe('host');
    expect(merged.warnings).toEqual([]);
  });

  it('a namespace belongs to the first source holding it — over both sides; a second one\'s are left out, said', () => {
    const merged = mergeTileHosts([
      part('host', [{ id: TEXT }]),
      part(SHOP, [], [{ id: CARD_ACTION, integrity: 'sha256-a' }]),
      part(OTHER, [{ id: CARD, integrity: 'sha256-c' }, { id: '@mosetta/ui@0.0.1/button/component', integrity: 'sha256-b' }]),
    ]);
    // shop holds acme by its PRIVATE side: other's public card of acme is not taken
    expect(merged.public.tileHostOf.has(CARD)).toBe(false);
    expect(merged.public.tileHostOf.has('@mosetta/ui@0.0.1/button/component'), 'nor a block of the host\'s namespace').toBe(false);
    expect(merged.warnings).toEqual([
      `${OTHER}: acme belongs to ${SHOP} — its entities of acme are not taken`,
      `${OTHER}: @mosetta/ui belongs to host — its entities of @mosetta/ui are not taken`,
    ]);
  });

  it('a host past the primary vouches for its tiles\' bytes: one without integrity is left out, said; a palette descriptor and a fragment need none', () => {
    const PALETTE = 'acme@1.0.0/__palette__/distribution';
    const FRAGMENT = 'acme@1.0.0/hero/prefab';
    const merged = mergeTileHosts([
      part('host', [{ id: ROOT }]),
      part(SHOP, [{ id: CARD }, { id: PALETTE, reference: { type: 'distribution' } }, { id: FRAGMENT, reference: { type: 'prefab' } }, { id: DAYJS, integrity: 'md5-x' }], [{ id: CARD_ACTION }]),
    ]);
    expect(merged.public.entities.map((e) => e.id), 'the primary\'s need none').toEqual([ROOT, PALETTE, FRAGMENT]);
    expect(merged.private.entities).toEqual([]);
    expect(merged.warnings).toEqual([
      `${SHOP}: ${CARD} names no integrity — not taken`,
      `${SHOP}: ${DAYJS} names no integrity — not taken`,
      `${SHOP}: ${CARD_ACTION} names no integrity — not taken`,
    ]);
  });

  it('a package may sit with several: the first stands; other bytes under the id are said', () => {
    const merged = mergeTileHosts([
      part('host', [{ id: DAYJS, integrity: 'sha384-a' }, { id: LODASH, integrity: 'sha384-l' }]),
      part(SHOP, [{ id: DAYJS, integrity: 'sha384-b' }, { id: LODASH, integrity: 'sha384-l' }]),
    ]);
    expect(merged.public.entities).toEqual([{ id: DAYJS, integrity: 'sha384-a' }, { id: LODASH, integrity: 'sha384-l' }]);
    expect(merged.warnings).toEqual([`${DAYJS}: ${SHOP} has other bytes than host — the first stands`]);
  });
});

describe('actionLineInstruction: an action runs only when a private catalog of the site names it', () => {
  const snapOf = (privateTileHostOf?: Map<string, string>): IFactoryTileDescriptor => ({
    entities: [], catalog: {}, graph: {}, sources: [{ key: 'host', publicBase: 'https://code/' }, { key: SHOP, publicBase: 'https://code/projects/p1/shop/' }], privateTileHostOf,
  });
  const route = (id: string): string => `/api/server-action/${id}/list`;

  it('named by the host: read from the host\'s private store', () => {
    const blogAction = '@mosetta/blog@0.0.1/posts/articles/server';
    const made = actionLineInstruction(route(blogAction), [], [], [], snapOf(new Map([[blogAction, 'host']])));
    expect(made).not.toBeInstanceOf(Response);
    expect(Object.values((made as { modules: Record<string, unknown> }).modules)[0]).toEqual({
      store: 'provider-private',
      path: '@mosetta/blog@0.0.1/posts/articles/articles.server.mjs',
    });
  });

  it('named by another source: read from that source\'s private store', () => {
    const made = actionLineInstruction(route(CARD_ACTION), [], [], [], snapOf(new Map([[CARD_ACTION, SHOP]])));
    expect(Object.values((made as { modules: Record<string, unknown> }).modules)[0]).toEqual({
      store: 'provider-private',
      path: 'acme@1.0.0/cards/cards.server.mjs',
      provider: SHOP,
    });
  });

  it('named by none — a module of another site lying in a store — is not found', async () => {
    const refused = actionLineInstruction(route(CARD_ACTION), [], [], [], snapOf(new Map()));
    expect((refused as Response).status).toBe(404);
    expect(await (refused as Response).json()).toEqual({ error: { code: 'ARTIFACT_NOT_FOUND', name: CARD_ACTION } });
  });

  it('a site whose catalogs could not be read runs nothing — and says to come again', async () => {
    const refused = actionLineInstruction(route(CARD_ACTION), [], [], [], snapOf());
    expect((refused as Response).status).toBe(503);
    expect((refused as Response).headers.get('retry-after')).toBe('5');
    expect(await (refused as Response).json()).toEqual({ error: { code: 'CATALOG_UNREADABLE' } });
    expect((actionLineInstruction(route(CARD_ACTION), []) as Response).status, 'nor without a snapshot at all').toBe(503);
  });
});

describe('the site isolate is told of every source', () => {
  it('PROVIDERS: the sources in order, key and base — the host\'s base alone without them', () => {
    const entities = [{ id: ROOT }];
    const catalog = tileDescriptorsOf(entities);
    const base = { entities, catalog, graph: graphOf(catalog) };
    const set = { siblings: {}, hash: 'h' };
    const told = siteLineInstruction({ engine: ROOT, preview: false, set, registry: [], snap: { ...base, sources: [{ key: 'host', publicBase: 'https://code/' }, { key: SHOP, publicBase: 'https://code/projects/p1/shop/' }] } });
    expect(told.data?.PROVIDERS).toEqual([{ key: 'host', publicBase: 'https://code/' }, { key: SHOP, publicBase: 'https://code/projects/p1/shop/' }]);
    expect(siteLineInstruction({ engine: ROOT, preview: false, set, registry: [], snap: base }).data?.PROVIDERS).toEqual([{ publicBase: '' }]);
  });
});

describe('collectBrowserBoot: links at the base of the entity\'s source', () => {
  const merged = mergeTileHosts([
    part('host', [{ id: ROOT_SCRIPT, integrity: 'sha384-s' }, { id: ROOT, dependencies: [] }]),
    part(SHOP, [{ id: CARD, dependencies: [DAYJS], assets: ['card.styles.css'], integrity: 'sha384-c' }, { id: DAYJS, integrity: 'sha384-d' }]),
  ]);
  const catalog = tileDescriptorsOf(merged.public.entities);
  const page = { reference: ROOT, children: [{ reference: CARD, children: [] }] };
  const boot = collectBrowserBoot(page, catalog, { [SHOP]: 'https://code/projects/p1/shop/' });

  it('the host\'s stay relative (the renderer prepends its base); another source\'s are absolute', () => {
    expect(boot.loaderPath?.startsWith('@mosetta/editor@0.0.1/page/loader.js')).toBe(true);
    const preloads = boot.preloadPaths.map((l) => l.path);
    expect(preloads.some((p) => p.startsWith('@mosetta/editor@0.0.1/page/page.component.js'))).toBe(true);
    expect(preloads.some((p) => p.startsWith('https://code/projects/p1/shop/acme@1.0.0/card/card.component.js'))).toBe(true);
    expect(preloads.some((p) => p.startsWith('https://code/projects/p1/shop/deps/dayjs@1.0.0/dayjs@1.0.0.js')), 'a package of the source, by its own entry').toBe(true);
    expect(boot.stylePaths.map((l) => l.path)).toEqual([expect.stringMatching(/^https:\/\/code\/projects\/p1\/shop\/acme@1\.0\.0\/card\/card\.styles\.css/)]);
  });

  it('a key the page has no base for falls back to the host (a stale slice never points nowhere)', () => {
    const lost = collectBrowserBoot(page, catalog);
    expect(lost.preloadPaths.some((l) => l.path.startsWith('acme@1.0.0/card/card.component.js'))).toBe(true);
  });
});
