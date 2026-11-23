// THE CALLING BLOCK, read by the runner (@mosetta/server-action core: BLOCK_ORIGIN_HEADER,
// BLOCK_HEADER). The browser says where an action's call comes from — a page and a node — and the
// runner finds that node on the page as published: the page's live revision (from `manifest.json`
// → immutable blob), or the draft a preview shows for a caller the host lets read drafts
// (DRAFT_ACCESS_HEADER); a draft's preview seen by anybody else is answered from the page as
// published. The node must be a tile of the action's own palette and release — no such page, no
// such node, another palette's tile, and the action is told of no block. Inside a prefab the node
// is read as rendered: the instance's fields filled. What is found goes to the action as is:
// translation references stay references.
import { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { MANIFEST_PATH, parseSiteManifest } from '@mosetta/content/manifest';
import type { ISiteManifest } from '@mosetta/content/manifest';
import { expandUnits, manifestPrefabLoader, projectNamespaceOf } from '@mosetta/content/units';
import type { IBlueprintNodeDoc, IUnitRef, IUnitSource } from '@mosetta/content/units';
import { parsePreviewToken, previewDocPath } from './previewToken';
import type { TOverrides } from './previewOverride';

export { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER };

/** a read of the content store: what lies under the key */
export type TContentGet = (key: string) => Promise<Response>;

const SERVER_MODULE_RE = /^_ns_(.+?)_t_server_n_([A-Za-z0-9]+)_v_([A-Za-z0-9_]+)$/;
const COMPONENT_RE = /^_ns_(.+?)_t_component_n_([A-Za-z0-9]+)_v_([A-Za-z0-9_]+)$/;
const PAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;
const NODE_ID_MAX = 256;
/** published revision blobs kept — immutable blobs never change */
const DOCS_KEPT = 32;
/** parsed manifests kept, by the content's generation — a publish is a new generation */
const MANIFESTS_KEPT = 128;

const json = async (res: Promise<Response>): Promise<unknown> => {
  const answer = await res;
  if (!answer.ok) {
    await answer.body?.cancel();
    return null;
  }
  try {
    return await answer.json();
  } catch {
    return null;
  }
};

const isNode = (value: unknown): value is IBlueprintNodeDoc => typeof value === 'object' && value !== null && typeof (value as { reference?: unknown }).reference === 'string';

function findNode(node: IBlueprintNodeDoc, id: string): IBlueprintNodeDoc | null {
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

/** kept under the key, the oldest dropped past `max` */
function keep<TValue>(map: Map<string, TValue>, key: string, value: TValue, max: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}

/**
 * Whether a block of `reference` may be an action's at `fullId`: a tile of the action's own palette
 * and release — in a look with overrides (ADR-0076) a block overridden runs at its draft's version.
 */
export function blockFitsModule(reference: string, fullId: string, overrides?: TOverrides): boolean {
  const module = SERVER_MODULE_RE.exec(fullId);
  const tile = COMPONENT_RE.exec(reference);
  if (!module || !tile) return false;
  const version = overrides?.[`${tile[1]}/${tile[2]}`] ?? tile[3];
  return tile[1] === module[1] && version === module[3];
}

/** the calling block's reader; one per runner, keeping the manifests and blobs it read */
export class BlockReader {
  private readonly docs = new Map<string, IBlueprintNodeDoc>();

  private readonly manifests = new Map<string, ISiteManifest>();

  /**
   * The block an action at `fullId` is called from, by the call's origin (`page=…&node=…`,
   * `preview=…&node=…`); null — none to vouch for. `store` — whose content it is (one runner
   * serves several projects); `generation` — the content's, when the runner knows it (what a
   * site's manifest is kept by).
   */
  async read(origin: string, fullId: string, get: TContentGet, { store, draftAccess, generation, overrides }: { store: string; draftAccess: boolean; generation: string | null; overrides?: TOverrides }): Promise<IBlock | null> {
    const module = SERVER_MODULE_RE.exec(fullId);
    const asked = new URLSearchParams(origin);
    const node = asked.get('node');
    if (!module || !node || node.length > NODE_ID_MAX) return null;
    let page: string;
    let doc: IBlueprintNodeDoc | null;
    let draft = false;
    let loadedManifest: ISiteManifest | null | undefined;
    const ensureManifest = async (): Promise<ISiteManifest | null> => {
      if (loadedManifest !== undefined) return loadedManifest;
      loadedManifest = await this.manifestOf(store, get, generation);
      return loadedManifest;
    };
    const preview = asked.get('preview');
    if (preview !== null) {
      const target = parsePreviewToken(preview);
      if (!target || target.kind !== 'pages') return null;
      page = target.page;
      if (draftAccess) {
        const read = await json(get(previewDocPath(target)));
        doc = isNode(read) ? read : null;
        draft = target.rev === undefined;
      } else {
        doc = await this.live(store, page, get, await ensureManifest());
      }
    } else {
      const named = asked.get('page');
      if (!named || !PAGE_NAME_RE.test(named)) return null;
      page = named;
      doc = await this.live(store, page, get, await ensureManifest());
    }
    if (!doc) return null;
    // a node inside a prefab is named `<prefab node>/<inner>`: found where the page is expanded
    const tree = node.includes('/') ? (await expandUnits(doc, this.ownPrefabs(await ensureManifest(), get))).doc : doc;
    const found = findNode(tree, node);
    if (!found || !blockFitsModule(found.reference, fullId, overrides)) return null;
    const settings = found.settings && typeof found.settings === 'object' && !Array.isArray(found.settings) ? found.settings : {};
    return { page, node, reference: found.reference, settings, draft };
  }

  private async manifestOf(store: string, get: TContentGet, generation: string | null): Promise<ISiteManifest | null> {
    const pointer = generation ? `${generation}|${store}` : null;
    if (pointer) {
      const cached = this.manifests.get(pointer);
      if (cached) return cached;
    }
    const parsed = parseSiteManifest(await json(get(MANIFEST_PATH)));
    if (parsed && pointer) keep(this.manifests, pointer, parsed, MANIFESTS_KEPT);
    return parsed;
  }

  /** a page's live document via its manifest blob key — immutable blobs are kept */
  private async live(store: string, page: string, get: TContentGet, manifest: ISiteManifest | null): Promise<IBlueprintNodeDoc | null> {
    const route = manifest?.routes.find((r) => r.name === page);
    if (!route) return null;
    const key = `${store}|${route.blob}`;
    const kept = this.docs.get(key);
    if (kept) return kept;
    const read = await json(get(route.blob));
    if (!isNode(read)) return null;
    keep(this.docs, key, read, DOCS_KEPT);
    return read;
  }

  /** the project's own prefabs, read live from the manifest — a library's prefab holds no block of the project's palette */
  private ownPrefabs(manifest: ISiteManifest | null, get: TContentGet): (unit: IUnitRef) => Promise<IUnitSource | null> {
    if (!manifest) return () => Promise.resolve(null);
    const namespace = projectNamespaceOf(manifest.config);
    const load = manifestPrefabLoader(manifest, get);
    return (unit) => (namespace && unit.namespace === namespace ? load(unit.name) : Promise.resolve(null));
  }
}
