// A site's code from several sources: one catalog merged from every source's, conflicts decided by
// the composition (a namespace — one source; a package — the first that has it), an action run only
// when a private catalog of the site names it, and boot links at the base of the entity's source.
import { describe, expect, it } from 'vitest';
import { mergeTileHosts, brandOfId } from '../../server/src/tileHosts';
import type { ITileHostDescriptors } from '../../server/src/tileHosts';
import { actionLineInstruction, siteLineInstruction } from '../../server/src/siteComposition';
import type { IFactoryTileDescriptor } from '../../server/src/siteComposition';
import { tileDescriptorsOf, collectBrowserBoot, graphOf } from '../../server/src/scriptEntries';
import type { ITileDescriptor } from '../../server/src/scriptEntries';

const ROOT = '_ns_mosetta-editor_t_component_n_page_v_0_0_1';
const ROOT_SCRIPT = '_ns_mosetta-editor_t_script_n_page_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const CARD = '_ns_acme_t_component_n_card_v_1_0_0';
const CARD_ACTION = '_ns_acme_t_server_n_cards_v_1_0_0';
const DAYJS = '_ns_package_t_package_n_dayjs_v_1_0_0';
const LODASH = '_ns_package_t_package_n_lodash_v_4_0_0';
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
      part(OTHER, [{ id: CARD, integrity: 'sha256-c' }, { id: '_ns_mosetta-ui_t_component_n_button_v_0_0_1', integrity: 'sha256-b' }]),
    ]);
    // shop holds acme by its PRIVATE side: other's public card of acme is not taken
    expect(merged.public.tileHostOf.has(CARD)).toBe(false);
    expect(merged.public.tileHostOf.has('_ns_mosetta-ui_t_component_n_button_v_0_0_1'), 'nor a block of the host\'s namespace').toBe(false);
    expect(merged.warnings).toEqual([
      `${OTHER}: acme belongs to ${SHOP} — its entities of acme are not taken`,
      `${OTHER}: mosetta-ui belongs to host — its entities of mosetta-ui are not taken`,
    ]);
  });

  it('a host past the primary vouches for its tiles\' bytes: one without integrity is left out, said; a palette descriptor and a fragment need none', () => {
    const PALETTE = '_ns_acme_t_distribution_n_acme_v_1_0_0';
    const FRAGMENT = '_ns_acme_t_prefab_n_hero_v_1_0_0';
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
    const made = actionLineInstruction(route('_ns_mosetta-blog_t_server_n_articles_v_0_0_1'), [], [], [], snapOf(new Map([['_ns_mosetta-blog_t_server_n_articles_v_0_0_1', 'host']])));
    expect(made).not.toBeInstanceOf(Response);
    expect(Object.values((made as { modules: Record<string, unknown> }).modules)[0]).toEqual({ store: 'provider-private', path: 'modules/_ns_mosetta-blog_t_server_n_articles_v_0_0_1/_ns_mosetta-blog_t_server_n_articles_v_0_0_1.js' });
  });

  it('named by another source: read from that source\'s private store', () => {
    const made = actionLineInstruction(route(CARD_ACTION), [], [], [], snapOf(new Map([[CARD_ACTION, SHOP]])));
    expect(Object.values((made as { modules: Record<string, unknown> }).modules)[0]).toEqual({ store: 'provider-private', path: `modules/${CARD_ACTION}/${CARD_ACTION}.js`, provider: SHOP });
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
    part(SHOP, [{ id: CARD, dependencies: [DAYJS], assets: [`${CARD}.css`], integrity: 'sha384-c' }, { id: DAYJS, integrity: 'sha384-d' }]),
  ]);
  const catalog = tileDescriptorsOf(merged.public.entities);
  const page = { reference: ROOT, children: [{ reference: CARD, children: [] }] };
  const boot = collectBrowserBoot(page, catalog, { [SHOP]: 'https://code/projects/p1/shop/' });

  it('the host\'s stay relative (the renderer prepends its base); another source\'s are absolute', () => {
    expect(boot.loaderPath?.startsWith(`modules/${ROOT_SCRIPT}/system.js`)).toBe(true);
    const preloads = boot.preloadPaths.map((l) => l.path);
    expect(preloads.some((p) => p.startsWith(`modules/${ROOT}/`))).toBe(true);
    expect(preloads.some((p) => p.startsWith(`https://code/projects/p1/shop/modules/${CARD}/${CARD}.js`))).toBe(true);
    expect(preloads.some((p) => p.startsWith(`https://code/projects/p1/shop/modules/${DAYJS}/${DAYJS}.js`)), 'a package of the source, by its own entry').toBe(true);
    expect(boot.stylePaths.map((l) => l.path)).toEqual([expect.stringMatching(new RegExp(`^https://code/projects/p1/shop/modules/${CARD}/${CARD}\\.css`))]);
  });

  it('a key the page has no base for falls back to the host (a stale slice never points nowhere)', () => {
    const lost = collectBrowserBoot(page, catalog);
    expect(lost.preloadPaths.some((l) => l.path.startsWith(`modules/${CARD}/`))).toBe(true);
  });
});
