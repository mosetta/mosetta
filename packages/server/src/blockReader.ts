// THE CALLING BLOCK, read by the runner (@mosetta/server-action core: BLOCK_ORIGIN_HEADER,
// BLOCK_HEADER). The browser says where an action's call comes from — a page and a node — and the
// runner finds that node on the page as published: the page's live revision, or the draft a
// preview shows for a caller the host lets read drafts (DRAFT_ACCESS_HEADER); a draft's preview
// seen by anybody else is answered from the page as published. The node must be a tile of the
// action's own palette and release — no such page, no such node, another palette's tile, and the
// action is told of no block. Inside a prefab the node is read as rendered: the instance's fields
// filled. What is found goes to the action as is: translation references stay references.
import { BLOCK_ORIGIN_HEADER, DRAFT_ACCESS_HEADER } from '@mosetta/server-action/core';
import type { IBlock } from '@mosetta/server-action/core';
import { CONFIG_PATH, metaPath, versionPath } from '@mosetta/content/paths';
import { contentPrefabLoader, expandUnits, projectNamespaceOf } from '@mosetta/content/units';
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
/** published revisions kept — a revision never changes */
const DOCS_KEPT = 32;
/** live revisions kept, by the content's generation — a publish is a new generation */
const LIVES_KEPT = 128;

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

/** the calling block's reader; one per runner, keeping the revisions it read */
export class BlockReader {
  private readonly docs = new Map<string, IBlueprintNodeDoc>();

  private readonly lives = new Map<string, number>();

  /**
   * The block an action at `fullId` is called from, by the call's origin (`page=…&node=…`,
   * `preview=…&node=…`); null — none to vouch for. `store` — whose content it is (one runner
   * serves several projects); `generation` — the content's, when the runner knows it (what a
   * page's live revision is kept by).
   */
  async read(origin: string, fullId: string, get: TContentGet, { store, draftAccess, generation, overrides }: { store: string; draftAccess: boolean; generation: string | null; overrides?: TOverrides }): Promise<IBlock | null> {
    const module = SERVER_MODULE_RE.exec(fullId);
    const asked = new URLSearchParams(origin);
    const node = asked.get('node');
    if (!module || !node || node.length > NODE_ID_MAX) return null;
    let page: string;
    let doc: IBlueprintNodeDoc | null;
    let draft = false;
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
        doc = await this.live(`${store}|${page}`, page, get, generation);
      }
    } else {
      const named = asked.get('page');
      if (!named || !PAGE_NAME_RE.test(named)) return null;
      page = named;
      doc = await this.live(`${store}|${page}`, page, get, generation);
    }
    if (!doc) return null;
    // a node inside a prefab is named `<prefab node>/<inner>`: found where the page is expanded
    const tree = node.includes('/') ? (await expandUnits(doc, await this.ownPrefabs(get))).doc : doc;
    const found = findNode(tree, node);
    if (!found || !blockFitsModule(found.reference, fullId, overrides)) return null;
    const settings = found.settings && typeof found.settings === 'object' && !Array.isArray(found.settings) ? found.settings : {};
    return { page, node, reference: found.reference, settings, draft };
  }

  /** a page's live revision, its document kept: revisions never change */
  private async live(whose: string, page: string, get: TContentGet, generation: string | null): Promise<IBlueprintNodeDoc | null> {
    const pointer = generation ? `${generation}|${whose}` : null;
    let rev = pointer ? this.lives.get(pointer) : undefined;
    if (rev === undefined) {
      const meta = await json(get(metaPath('pages', page))) as { live?: unknown } | null;
      if (typeof meta?.live !== 'number') return null;
      rev = meta.live;
      if (pointer) keep(this.lives, pointer, rev, LIVES_KEPT);
    }
    const key = `${whose}@${rev}`;
    const kept = this.docs.get(key);
    if (kept) return kept;
    const read = await json(get(versionPath('pages', page, rev)));
    if (!isNode(read)) return null;
    keep(this.docs, key, read, DOCS_KEPT);
    return read;
  }

  /** the project's own prefabs, read live — a library's prefab holds no block of the project's palette */
  private async ownPrefabs(get: TContentGet): Promise<(unit: IUnitRef) => Promise<IUnitSource | null>> {
    const namespace = projectNamespaceOf(await json(get(CONFIG_PATH)));
    const load = contentPrefabLoader(get);
    return (unit) => (namespace && unit.namespace === namespace ? load(unit.name) : Promise.resolve(null));
  }
}
