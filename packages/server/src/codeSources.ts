// A SITE'S CODE SOURCES, merged (ADR-0070): the catalogs of every source the site's code comes from
// — the platform's (the host, first), a project's distributions, another vendor's — as ONE catalog
// where an entity's address is its source's base and the formula (`modules/<id>/<id>.js`), found
// by its id. The page never says where its code lives: the catalog does.
//
// Conflicts are decided here, by the composition, never in the browser:
// - a NAMESPACE belongs to one source — the first that has anything of it: blocks of `acme` are
//   read only from the source that holds `acme`, and a second source's entities of it are left
//   out (said, in the warnings);
// - PACKAGES (`_ns_package_…`) may sit with several: one id is one set of bytes, and the first
//   source that has it is the one read from (as the first released copy of a package stands);
//   other bytes under the same id are said, the first still stands.
import type { ICatalogEntity } from './scriptEntries';

const NAMESPACE_RE = /^_ns_([a-z0-9-]+)_t_/;

/** the namespace whose entities any source may hold: one id is one set of bytes */
const SHARED_NAMESPACE = 'package';

/** the namespace an id names, or null for an id of no namespace */
export const namespaceOfId = (id: string): string | null => NAMESPACE_RE.exec(id)?.[1] ?? null;

/** one source's catalogs as read: its key, its public and its private entities */
export interface ISourceCatalogs {
  readonly key: string;
  readonly public: readonly ICatalogEntity[];
  readonly private: readonly ICatalogEntity[];
}

export interface IMergedCatalog {
  /** every entity once — one of a source other than the host carries that source's key (`provider`) */
  readonly entities: readonly ICatalogEntity[];
  /** id → the key of the source it is read from */
  readonly tileHostOf: ReadonlyMap<string, string>;
}

export interface IMergedSources {
  readonly public: IMergedCatalog;
  readonly private: IMergedCatalog;
  /** what was left out, and why */
  readonly warnings: readonly string[];
}

/** the first source in order that has anything of a namespace owns it — over both sides of every source */
function ownersOf(parts: readonly ISourceCatalogs[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const part of parts) {
    for (const entity of [...part.public, ...part.private]) {
      const ns = typeof entity?.id === 'string' ? namespaceOfId(entity.id) : null;
      if (ns && ns !== SHARED_NAMESPACE && !owners.has(ns)) owners.set(ns, part.key);
    }
  }
  return owners;
}

export function mergeSources(parts: readonly ISourceCatalogs[]): IMergedSources {
  const host = parts[0]?.key;
  const owners = ownersOf(parts);
  const warnings: string[] = [];
  const said = new Set<string>();
  const say = (line: string): void => {
    if (said.has(line)) return;
    said.add(line);
    warnings.push(line);
  };
  const side = (pick: (part: ISourceCatalogs) => readonly ICatalogEntity[]): IMergedCatalog => {
    const taken = new Map<string, ICatalogEntity>();
    const tileHostOf = new Map<string, string>();
    for (const part of parts) {
      for (const entity of pick(part)) {
        if (!entity || typeof entity.id !== 'string') continue;
        const ns = namespaceOfId(entity.id);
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
