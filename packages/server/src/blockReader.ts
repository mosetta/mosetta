// THE CALLING BLOCK, read by the runner (@mosetta/server-action core: BLOCK_ORIGIN_HEADER,
// BLOCK_HEADER). The browser says where an action's call comes from — a page and a node — and the
// runner finds that node on the page as published: the page's live revision (from `manifest.json`
// → immutable blob), or the draft a preview shows for a caller the host lets read drafts
// (DRAFT_ACCESS_HEADER); a draft's preview seen by anybody else is answered from the page as
// published. The node must be a tile of the action's own palette and release — no such page, no
// such node, another palette's tile, and the action is told of no block. Inside a prefab the node
// is read as rendered: the instance's fields filled. What is found goes to the action as is:
// translation references stay references.
import { parseBlueprintRef, parseTileId } from '@mosetta/runtime/naming';
import { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { projectNamespaceOf, UnitExpander, UnitLoaders } from '@mosetta/content/units';
import type { IBlueprintNodeDoc, IUnitRef, IUnitSource } from '@mosetta/content/units';
import { LruCache } from './internal/lruCache';
import { parsePreviewToken, previewDocPath } from './previewToken';
import type { TOverrides } from './previewOverride';

export { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER };

/** a read of the content store: what lies under the key */
export type TContentGet = (key: string) => Promise<Response>;

/** Context for resolving a calling block from content storage. */
export interface IBlockReadOptions {
  readonly store: string;
  readonly draftAccess: boolean;
  readonly generation: string | null;
  readonly manifest?: ISiteManifest;
  readonly overrides?: TOverrides;
}

const PAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const NODE_ID_MAX = 256;
/** published revision blobs kept — immutable blobs never change */
const DOCS_KEPT = 32;
/** parsed manifests kept, by the content's generation — a publish is a new generation */
const MANIFESTS_KEPT = 128;

async function readJson(res: Promise<Response>): Promise<unknown> {
  const answer = await res;
  if (!answer.ok) {
    await answer.body?.cancel();
    return null;
  }
  try {
    return await answer.json();
  } catch {
    // fallback: unreadable or malformed JSON is treated as no document
    return null;
  }
}

function isNode(value: unknown): value is IBlueprintNodeDoc {
  return typeof value === 'object' && value !== null && typeof (value as { reference?: unknown }).reference === 'string';
}

function findNode(node: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

/**
 * Whether a block of `reference` may be an action's at `fullId`: a tile of the action's own palette
 * and release — in a look with overrides, a block overridden runs at its draft's version.
 */
export function blockFitsModule(reference: string, fullId: string, overrides?: TOverrides): boolean {
  const module = parseTileId(fullId);
  const tile = parseBlueprintRef(reference);
  if (!module || module.facet !== 'server' || module.version === 'live' || !tile || tile.facet !== 'component' || tile.version === 'live') {
    return false;
  }
  const version = overrides?.[`${tile.pkg}/${tile.tile}`] ?? tile.version;
  return tile.pkg === module.pkg && version === module.version;
}

/** the calling block's reader; one per runner, keeping the manifests and blobs it read */
export class BlockReader {
  private readonly docs = new LruCache<string, IBlueprintNodeDoc>(DOCS_KEPT);

  private readonly manifests = new LruCache<string, ISiteManifest>(MANIFESTS_KEPT);

  /**
   * The block an action at `fullId` is called from, by the call's origin (`page=…&node=…`,
   * `preview=…&node=…`); null — none to vouch for. `store` — whose content it is (one runner
   * serves several projects); `generation` — the content's, when the runner knows it (what a
   * site's manifest is kept by).
   */
  async read(...args: [origin: string, fullId: string, get: TContentGet, options: IBlockReadOptions]): Promise<IBlock | null> {
    const [origin, fullId, get, options] = args;
    const module = parseTileId(fullId);
    const asked = new URLSearchParams(origin);
    const node = asked.get('node');
    if (!module || module.facet !== 'server' || module.version === 'live' || !node || node.length > NODE_ID_MAX) return null;
    let loadedManifest: ISiteManifest | null | undefined;
    const ensureManifest = async (): Promise<ISiteManifest | null> => {
      if (loadedManifest === undefined) {
        loadedManifest = options.manifest ?? await this.manifestOf(options.store, get, options.generation);
      }
      return loadedManifest;
    };
    const resolved = await this.resolveDocument(asked, { get, options, ensureManifest });
    if (!resolved) return null;
    // a node inside a prefab is named `<prefab node>/<inner>`: found where the page is expanded
    const tree = node.includes('/') ? (await UnitExpander.expand(resolved.doc, this.ownPrefabs(await ensureManifest(), get))).doc : resolved.doc;
    const found = findNode(tree, node);
    if (!found || !blockFitsModule(found.reference, fullId, options.overrides)) return null;
    const settings = found.settings && typeof found.settings === 'object' && !Array.isArray(found.settings) ? found.settings : {};
    return { page: resolved.page, node, reference: found.reference, settings, draft: resolved.draft };
  }

  private async resolveDocument(
    asked: URLSearchParams,
    ctx: { readonly get: TContentGet; readonly options: IBlockReadOptions; readonly ensureManifest: () => Promise<ISiteManifest | null> },
  ): Promise<{ readonly page: string; readonly doc: IBlueprintNodeDoc; readonly draft: boolean } | null> {
    const preview = asked.get('preview');
    if (preview !== null) {
      const target = parsePreviewToken(preview);
      if (!target || target.kind !== 'pages') return null;
      if (ctx.options.draftAccess) {
        const read = await readJson(ctx.get(previewDocPath(target)));
        return isNode(read) ? { page: target.page, doc: read, draft: target.rev === undefined } : null;
      }
      const doc = await this.live({ store: ctx.options.store, page: target.page, get: ctx.get, manifest: await ctx.ensureManifest() });
      return doc ? { page: target.page, doc, draft: false } : null;
    }
    const named = asked.get('page');
    if (!named || !PAGE_NAME_RE.test(named)) return null;
    const doc = await this.live({ store: ctx.options.store, page: named, get: ctx.get, manifest: await ctx.ensureManifest() });
    return doc ? { page: named, doc, draft: false } : null;
  }

  private async manifestOf(store: string, get: TContentGet, generation: string | null): Promise<ISiteManifest | null> {
    const pointer = generation ? `${generation}|${store}` : null;
    if (pointer) {
      const cached = this.manifests.peek(pointer);
      if (cached) return cached;
    }
    const parsed = parseSiteManifest(await readJson(get(MANIFEST_PATH)));
    if (parsed && pointer) this.manifests.set(pointer, parsed);
    return parsed;
  }

  /** a page's live document via its manifest blob key — immutable blobs are kept */
  private async live(input: { readonly store: string; readonly page: string; readonly get: TContentGet; readonly manifest: ISiteManifest | null }): Promise<IBlueprintNodeDoc | null> {
    const route = input.manifest?.routes.find((r) => r.name === input.page);
    if (!route) return null;
    const key = `${input.store}|${route.blob}`;
    const kept = this.docs.peek(key);
    if (kept) return kept;
    const read = await readJson(input.get(route.blob));
    if (!isNode(read)) return null;
    this.docs.set(key, read);
    return read;
  }

  /** the project's own prefabs, read live from the manifest — a library's prefab holds no block of the project's palette */
  private ownPrefabs(manifest: ISiteManifest | null, get: TContentGet): (unit: IUnitRef) => Promise<IUnitSource | null> {
    if (!manifest) return () => Promise.resolve(null);
    const namespace = projectNamespaceOf(manifest.config);
    const load = UnitLoaders.fromManifest(manifest, get);
    return (unit) => (namespace && unit.namespace === namespace ? load(unit.name) : Promise.resolve(null));
  }
}
