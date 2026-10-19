// A SITE'S TILE HOSTS, merged (ADR-0070): the tile host descriptors (`modules.json`) of every tile
// host the site's tiles come from — the platform's (the primary, first), a project's tile palettes,
// another vendor's — as ONE factory tile descriptor, where a tile's address is its host's base and
// the formula (`modules/<id>/<id>.js`), found by its id. A blueprint never says where its tiles lie:
// the descriptor does.
//
// Conflicts are decided here, by the factory, never in the browser:
// - a tile BRAND belongs to one tile host — the first that has anything of it: tiles of `acme` are
//   read only from the host that holds `acme`, and a second host's tiles of it are left out (said,
//   in the warnings);
// - PACKAGE tiles (`_ns_package_…`) may sit with several: one id is one set of bytes, and the first
//   host that has it is the one read from (as the first released copy of a package stands); other
//   bytes under the same id are said, the first still stands.
import type { ITileDescriptor } from './scriptEntries';

const NAMESPACE_RE = /^_ns_([a-z0-9-]+)_t_/;

/** the namespace whose entities any source may hold: one id is one set of bytes */
const SHARED_NAMESPACE = 'package';

/** the namespace an id names, or null for an id of no namespace */
export const brandOfId = (id: string): string | null => NAMESPACE_RE.exec(id)?.[1] ?? null;

/** one source's catalogs as read: its key, its public and its private entities */
export interface ITileHostDescriptors {
  readonly key: string;
  readonly public: readonly ITileDescriptor[];
  readonly private: readonly ITileDescriptor[];
}

export interface IMergedDescriptors {
  /** every entity once — one of a source other than the host carries that source's key (`provider`) */
  readonly entities: readonly ITileDescriptor[];
  /** id → the key of the source it is read from */
  readonly tileHostOf: ReadonlyMap<string, string>;
}

export interface IMergedTileHosts {
  readonly public: IMergedDescriptors;
  readonly private: IMergedDescriptors;
  /** what was left out, and why */
  readonly warnings: readonly string[];
}

/** the first source in order that has anything of a namespace owns it — over both sides of every source */
function ownersOf(parts: readonly ITileHostDescriptors[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const part of parts) {
    for (const entity of [...part.public, ...part.private]) {
      const ns = typeof entity?.id === 'string' ? brandOfId(entity.id) : null;
      if (ns && ns !== SHARED_NAMESPACE && !owners.has(ns)) owners.set(ns, part.key);
    }
  }
  return owners;
}

export function mergeTileHosts(parts: readonly ITileHostDescriptors[]): IMergedTileHosts {
  const host = parts[0]?.key;
  const owners = ownersOf(parts);
  const warnings: string[] = [];
  const said = new Set<string>();
  const say = (line: string): void => {
    if (said.has(line)) return;
    said.add(line);
    warnings.push(line);
  };
  const side = (pick: (part: ITileHostDescriptors) => readonly ITileDescriptor[]): IMergedDescriptors => {
    const taken = new Map<string, ITileDescriptor>();
    const tileHostOf = new Map<string, string>();
    for (const part of parts) {
      for (const entity of pick(part)) {
        if (!entity || typeof entity.id !== 'string') continue;
        const ns = brandOfId(entity.id);
        const owner = ns && ns !== SHARED_NAMESPACE ? owners.get(ns) : undefined;
        if (owner && owner !== part.key) {
          say(`${part.key}: ${ns} belongs to ${owner} — its entities of ${ns} are not taken`);
          continue;
        }
        const held = taken.get(entity.id);
        if (held) {
          if (held.integrity !== entity.integrity) say(`${entity.id}: ${part.key} has other bytes than ${tileHostOf.get(entity.id)} — the first stands`);
          continue;
        }
        taken.set(entity.id, part.key === host ? entity : { ...entity, provider: part.key });
        tileHostOf.set(entity.id, part.key);
      }
    }
    return { entities: [...taken.values()], tileHostOf };
  };
  return { public: side((p) => p.public), private: side((p) => p.private), warnings };
}
