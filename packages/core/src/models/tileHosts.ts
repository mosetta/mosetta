// A SITE'S TILE HOSTS, merged: the three-tier tile host catalogs (`index.json` + `<pkg>@<ver>/manifest.json`) of every tile
// host the site's tiles come from — the platform's (the primary, first), a project's tile palettes,
// another vendor's — as ONE factory tile descriptor, where a tile's address is its host's base and
// the canonical formula (`<pkg>@<ver>/<tile>/<tileBase>.<facet>.js`), found by its id. A blueprint never says
// where its tiles lie: the descriptor does.
//
// Conflicts are decided here, by the factory, never in the browser:
// - a tile BRAND (package name) belongs to one tile host — the first that has anything of it: tiles
//   of `acme` are read only from the host that holds `acme`, and a second host's tiles of it are
//   left out (said, in the warnings);
// - PACKAGE dependencies (`deps/...`) may sit with several: one id is one set of bytes, and the
//   first host that has it is the one read from (as the first released copy of a package stands);
//   other bytes under the same id are said, the first still stands;
// - a tile of a host other than the primary is taken only with its TILE INTEGRITY: the bytes the
//   factory and the browser load from there are checked against it. A tile palette descriptor and a
//   fragment name no artifact of their own and need none.
// - an OVERLAY (a draft build laid over a tile host for one look) is taken over the merge:
//   its entities of the brands its host owns replace those under the same id and join the rest —
//   with their integrity, like any host's but the primary's.

import { isDepId, packageOfId } from '../naming.mjs';
import type { IExtensionSlotTarget, IVariantSlotSwitch } from './extensions';

/**
 * @doc Tile hosts, merged
 *
 * Where a site's tiles come from, as one list. A site's tiles may lie with several TILE HOSTS —
 * the platform's (the primary, always first), a project's own palettes, another vendor's — each
 * publishing a descriptor of what it holds. `mergeTileHosts(parts)` folds the descriptors into
 * one, so a page never says where its tiles lie: the merged descriptor does, by id. Conflicts
 * are decided here, once, never in the browser, and whatever is left out is said in `warnings`.
 *
 * A part (`ITileHostDescriptors`) is a host's `key` with its `public` and `private` entities
 * (`ITileDescriptorLike`: an `id`, a `reference.type`, an `integrity`), or an overlay (`over`).
 * The result (`IMergedTileHosts`) has both sides merged (`IMergedDescriptors`: the `entities`,
 * each once, and `tileHostOf`, id → the key it is read from) and the warnings. `brandOfId(id)`
 * reads the brand — the package name — off a tile's id
 * ({@link models/commonModels|tile references and nodes}).
 *
 * ![How Tile Palettes, Page Blueprints, and the Mosetta Factory compose a living mosaic across independent tile hosts.](../../docs-assets/architecture-overview.jpg "Mosetta System Architecture")
 */

/**
 * @topic Who owns a brand
 *
 * A brand (a package name: `acme` in `acme@0.0.1/hero/component` or `@acme/ui` in
 * `@acme/ui@0.0.1/hero/component`) belongs to one host — the first in order that has anything of
 * it, over both its sides. Tiles of that brand are read from that host only; a later host's tiles
 * of it are left out, with a warning naming the owner. Dependency artifacts (`deps/...`, reported
 * under the `package` shared namespace) are the exception — shared libraries, one id of which is
 * one set of bytes — and may sit with several hosts: the first that has an id is read from, and
 * another host's copy with other bytes under the same id is said, the first still standing.
 */

/**
 * @topic Integrity
 *
 * The primary host is trusted as it is. A tile of any other host is taken only with its
 * `integrity` — `sha256-…`, `sha384-…` or `sha512-…` of its artifact's bytes — which whoever
 * loads the tile from there checks the bytes against; one without is left out and said. A
 * palette's own descriptor (`distribution`) and a prefab (`prefab`) name no artifact and need
 * none. Every entity taken from a host other than the primary carries that host's key as
 * `provider`.
 */

/**
 * @topic Overlays
 *
 * A part with `over` is laid over the host it names, after the merge: a build not yet released,
 * shown in place of the released one for one look. Its entities of the brands that host owns
 * (and `package` ones) replace what sits under the same id and join the rest; an entity of a
 * brand the host does not own, or one without integrity, is left out and said. What is taken
 * carries the overlay's key as `provider`.
 */

/**
 * @example Two hosts and an overlay
 *
 * ```ts
 * import { mergeTileHosts } from '@mosetta/core';
 *
 * const merged = mergeTileHosts([
 *   { key: 'platform', public: [{ id: '@mosetta/ui-kit-react@0.0.27/heading/component' }], private: [] },
 *   { key: 'acme-site', public: [
 *     { id: 'acme@0.0.1/hero/component', integrity: 'sha384-…' },
 *     { id: 'acme@0.0.1/promo/component' },                                            // no integrity
 *     { id: '@mosetta/ui-kit-react@0.0.27/heading/component', integrity: 'sha384-…' }, // not its brand
 *   ], private: [] },
 *   { key: 'acme-draft', over: 'acme-site', public: [{ id: 'acme@0.0.2/hero/component', integrity: 'sha384-…' }], private: [] },
 * ]);
 *
 * merged.public.entities.map((e) => e.id);
 * // the heading (from platform), hero 0.0.1 (provider 'acme-site'), hero 0.0.2 (provider 'acme-draft')
 * merged.warnings;
 * // ['acme-site: acme@0.0.1/promo/component names no integrity — not taken',
 * //  'acme-site: @mosetta/ui-kit-react belongs to platform — its entities of @mosetta/ui-kit-react are not taken']
 * ```
 */

/** what the merge reads of a tile descriptor — the factory's and the editor's carry more */
export interface ITileDescriptorLike {
  readonly id: string;
  readonly reference?: { readonly type?: string };
  readonly integrity?: string;
  /** the tile host it is read from; absent — the primary */
  readonly provider?: string;
  readonly definesSlots?: readonly string[];
  readonly extendsSlot?: IExtensionSlotTarget;
  /** Render only the selected child slot. The setting names a variant as `<palette>:<key>`. */
  readonly variantSlotSwitch?: IVariantSlotSwitch;
}

/** the namespace whose entities any source may hold: one id is one set of bytes */
const SHARED_NAMESPACE = 'package';

/** the sides that name no artifact of their own — a tile palette descriptor, a fragment */
const WITHOUT_ARTIFACT = new Set(['distribution', 'prefab']);

/** whether a tile vouches for the bytes of its artifact — what a host other than the primary must do */
const vouched = (entity: ITileDescriptorLike): boolean => WITHOUT_ARTIFACT.has(entity.reference?.type ?? '')
  || (typeof entity.integrity === 'string' && /^sha(256|384|512)-/.test(entity.integrity));

/** the brand (package name) an id names, `'package'` for shared deps, or null if invalid */
export const brandOfId = (id: string): string | null => (isDepId(id) ? SHARED_NAMESPACE : packageOfId(id));

/** one source's catalogs as read: its key, its public and its private entities */
export interface ITileHostDescriptors<T extends ITileDescriptorLike = ITileDescriptorLike> {
  readonly key: string;
  readonly public: readonly T[];
  readonly private: readonly T[];
  /** an overlay: the key of the tile host it is laid over — taken after every other part */
  readonly over?: string;
}

export interface IMergedDescriptors<T extends ITileDescriptorLike = ITileDescriptorLike> {
  /** every entity once — one of a source other than the host carries that source's key (`provider`) */
  readonly entities: readonly T[];
  /** id → the key of the source it is read from */
  readonly tileHostOf: ReadonlyMap<string, string>;
}

export interface IMergedTileHosts<T extends ITileDescriptorLike = ITileDescriptorLike> {
  readonly public: IMergedDescriptors<T>;
  readonly private: IMergedDescriptors<T>;
  /** what was left out, and why */
  readonly warnings: readonly string[];
}

/** the first source in order that has anything of a namespace owns it — over both sides of every source */
function ownersOf(parts: readonly ITileHostDescriptors<ITileDescriptorLike>[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const part of parts) {
    for (const entity of [...part.public, ...part.private]) {
      const ns = typeof entity?.id === 'string' ? brandOfId(entity.id) : null;
      if (ns && ns !== SHARED_NAMESPACE && !owners.has(ns)) owners.set(ns, part.key);
    }
  }
  return owners;
}

interface IMergeSideState<T extends ITileDescriptorLike> {
  readonly taken: Map<string, T>;
  readonly tileHostOf: Map<string, string>;
  readonly host: string | undefined;
  readonly owners: ReadonlyMap<string, string>;
  readonly say: (line: string) => void;
}

function takeBaseEntity<T extends ITileDescriptorLike>(
  state: IMergeSideState<T>,
  partKey: string,
  entity: T,
): void {
  if (!entity || typeof entity.id !== 'string') return;
  const ns = brandOfId(entity.id);
  const owner = ns && ns !== SHARED_NAMESPACE ? state.owners.get(ns) : undefined;
  if (owner && owner !== partKey) {
    state.say(`${partKey}: ${ns} belongs to ${owner} — its entities of ${ns} are not taken`);
    return;
  }
  if (partKey !== state.host && !vouched(entity)) {
    state.say(`${partKey}: ${entity.id} names no integrity — not taken`);
    return;
  }
  const held = state.taken.get(entity.id);
  if (held) {
    if (held.integrity !== entity.integrity) {
      state.say(`${entity.id}: ${partKey} has other bytes than ${state.tileHostOf.get(entity.id)} — the first stands`);
    }
    return;
  }
  state.taken.set(entity.id, partKey === state.host ? entity : { ...entity, provider: partKey });
  state.tileHostOf.set(entity.id, partKey);
}

function takeOverlayEntity<T extends ITileDescriptorLike>(
  state: IMergeSideState<T>,
  overlay: ITileHostDescriptors<T>,
  entity: T,
): void {
  if (!entity || typeof entity.id !== 'string') return;
  const ns = brandOfId(entity.id);
  if (ns !== SHARED_NAMESPACE && (!ns || state.owners.get(ns) !== overlay.over)) {
    state.say(`${overlay.key}: ${entity.id} is no tile of ${String(overlay.over)} — not taken`);
    return;
  }
  if (!vouched(entity)) {
    state.say(`${overlay.key}: ${entity.id} names no integrity — not taken`);
    return;
  }
  state.taken.set(entity.id, { ...entity, provider: overlay.key });
  state.tileHostOf.set(entity.id, overlay.key);
}

export function mergeTileHosts<T extends ITileDescriptorLike>(all: readonly ITileHostDescriptors<T>[]): IMergedTileHosts<T> {
  const parts = all.filter((part) => part.over === undefined);
  const overlays = all.filter((part) => part.over !== undefined);
  const host = parts[0]?.key;
  const owners = ownersOf(parts);
  const warnings: string[] = [];
  const said = new Set<string>();
  const say = (line: string): void => {
    if (said.has(line)) return;
    said.add(line);
    warnings.push(line);
  };
  const mergeSide = (pick: (part: ITileHostDescriptors<T>) => readonly T[]): IMergedDescriptors<T> => {
    const state: IMergeSideState<T> = { taken: new Map(), tileHostOf: new Map(), host, owners, say };
    for (const part of parts) {
      for (const entity of pick(part)) takeBaseEntity(state, part.key, entity);
    }
    for (const overlay of overlays) {
      for (const entity of pick(overlay)) takeOverlayEntity(state, overlay, entity);
    }
    return { entities: [...state.taken.values()], tileHostOf: state.tileHostOf };
  };
  return { public: mergeSide((p) => p.public), private: mergeSide((p) => p.private), warnings };
}
