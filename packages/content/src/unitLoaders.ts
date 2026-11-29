import type { IBlueprintNodeDoc, IPageDoc, IPrefabDoc, IPrefabField } from './model';
import type { ISiteManifest } from './manifest';

export interface IUnitRef {
  /** the author: the project's namespace, or a library's */
  readonly namespace: string;
  readonly name: string;
}

export interface IUnitSource {
  readonly root: IBlueprintNodeDoc;
  /** the prefab's revision (a content prefab) or content digest (a distribution's) — keys the render cache */
  readonly rev: number;
  readonly fields?: readonly IPrefabField[];
}

/** where a distribution keeps a library's prefab in its public code store (what the build writes) */
export const prefabPath = (namespace: string, name: string): string => `prefabs/${namespace}/${name}.json`;

/** a small, stable number for a text — a distribution's prefab has no revision counter, its digest is its revision */
export function textDigest(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Factory for ETag-revalidated distribution, content-store, and manifest prefab loaders. */
export class UnitLoaders {
  static fromDistribution(
    publicBase: string | ((namespace: string) => string),
    fetchImpl: typeof fetch = fetch,
  ): (unit: IUnitRef) => Promise<IUnitSource | null> {
    const baseOf = typeof publicBase === 'function' ? publicBase : () => publicBase;
    const known = new Map<string, { etag: string | null; unit: IUnitSource }>();
    return async (ref) => {
      const url = `${baseOf(ref.namespace)}${prefabPath(ref.namespace, ref.name)}`;
      const cached = known.get(url);
      let res: Response;
      try {
        res = await fetchImpl(url, { headers: cached?.etag ? { 'If-None-Match': cached.etag } : {} });
      } catch {
        // fallback: unreachable distribution prefab reuses cached copy or renders without chrome
        return cached?.unit ?? null;
      }
      if (cached && res.status === 304) return cached.unit;
      if (!res.ok) return null;
      const text = await res.text();
      let parsed: { root?: unknown; fields?: unknown };
      try {
        parsed = JSON.parse(text) as { root?: unknown; fields?: unknown };
      } catch {
        // fallback: malformed distribution prefab JSON is treated as absent
        return null;
      }
      if (!parsed.root || typeof parsed.root !== 'object') return null;
      const unit: IUnitSource = {
        root: parsed.root as IBlueprintNodeDoc,
        rev: textDigest(text),
        ...(Array.isArray(parsed.fields) ? { fields: parsed.fields as IPrefabField[] } : {}),
      };
      known.set(url, { etag: res.headers.get('ETag'), unit });
      return unit;
    };
  }

  static fromContent(get: (key: string) => Promise<Response>): (name: string) => Promise<IUnitSource | null> {
    return async (name) => {
      const metaRes = await get(`prefabs/${name}/prefab.json`);
      if (!metaRes.ok) return null;
      const meta = (await metaRes.json()) as { live?: unknown };
      if (typeof meta.live !== 'number') return null;
      const docRes = await get(`prefabs/${name}/versions/${meta.live}.json`);
      if (!docRes.ok) return null;
      const doc = (await docRes.json()) as IBlueprintNodeDoc & { root?: IBlueprintNodeDoc; fields?: unknown };
      return {
        root: doc.root ?? doc,
        rev: meta.live,
        ...(Array.isArray(doc.fields) ? { fields: doc.fields as IPrefabField[] } : {}),
      };
    };
  }

  static fromManifest(
    manifest: ISiteManifest,
    get: (key: string) => Promise<Response>,
  ): (name: string) => Promise<IUnitSource | null> {
    return async (name) => {
      const entry = manifest.prefabs[name];
      if (!entry) return null;
      const docRes = await get(entry.blob);
      if (!docRes.ok) {
        await docRes.body?.cancel();
        return null;
      }
      const doc = (await docRes.json()) as IBlueprintNodeDoc & { root?: IBlueprintNodeDoc; fields?: unknown };
      return {
        root: doc.root ?? doc,
        rev: entry.rev,
        ...(Array.isArray(doc.fields) ? { fields: doc.fields as IPrefabField[] } : {}),
      };
    };
  }
}

/** @deprecated Use UnitLoaders.fromDistribution(...) instead. */
export function prefabLoader(
  publicBase: string | ((namespace: string) => string),
  fetchImpl: typeof fetch = fetch,
): (unit: IUnitRef) => Promise<IUnitSource | null> {
  return UnitLoaders.fromDistribution(publicBase, fetchImpl);
}

/** @deprecated Use UnitLoaders.fromContent(...) instead. */
export function contentPrefabLoader(get: (key: string) => Promise<Response>): (name: string) => Promise<IUnitSource | null> {
  return UnitLoaders.fromContent(get);
}

/** @deprecated Use UnitLoaders.fromManifest(...) instead. */
export function manifestPrefabLoader(
  manifest: ISiteManifest,
  get: (key: string) => Promise<Response>,
): (name: string) => Promise<IUnitSource | null> {
  return UnitLoaders.fromManifest(manifest, get);
}

/** the project's own namespace, as its content config names it (`config.json`: `namespace`) — or null */
export function projectNamespaceOf(config: unknown): string | null {
  const ns = (config as { namespace?: unknown } | null)?.namespace;
  return typeof ns === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(ns) ? ns : null;
}

/** the path the canvas previews a prefab under */
export const PREFAB_CANVAS_PATTERN = '/';

/** a prefab (a draft or a revision) as the editor edits it */
export function prefabAsPage(prefab: IPrefabDoc): IPageDoc {
  const { root, fields, devOnly, history, redo, seq, createdAt, baseRev, title } = prefab;
  return {
    ...root,
    pattern: PREFAB_CANVAS_PATTERN,
    ...(fields ? { fields } : {}),
    ...(devOnly ? { devOnly } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(baseRev !== undefined ? { baseRev } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(history ? { history } : {}),
    ...(redo ? { redo } : {}),
  };
}

/** what the editor wrote, stored as the prefab it is: the page's own things (route, meta) dropped */
export function pageAsPrefab(page: IPageDoc): IPrefabDoc {
  const { id, reference, children, slot, settings, ssr, fields, devOnly, history, redo, seq, createdAt, baseRev, title } = page;
  const root: IBlueprintNodeDoc = {
    id,
    reference,
    children,
    ...(slot !== undefined ? { slot } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(ssr !== undefined ? { ssr } : {}),
  };
  return {
    root,
    ...(fields ? { fields } : {}),
    ...(devOnly ? { devOnly } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(baseRev !== undefined ? { baseRev } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(history ? { history } : {}),
    ...(redo ? { redo } : {}),
  };
}

/** the namespace a module or prefab reference is authored under (`_ns_<namespace>_t_…`), or null */
export const namespaceOfReference = (reference: string): string | null => /^_ns_(.+?)_t_/.exec(reference)?.[1] ?? null;

/** A document without the blocks of disconnected distributions (or replaced by `standIn`). */
export function withoutDistributions<T extends IBlueprintNodeDoc>(
  doc: T,
  namespaces: readonly string[],
  standIn?: (node: IBlueprintNodeDoc) => IBlueprintNodeDoc,
): T {
  if (!namespaces.length) return doc;
  const off = new Set(namespaces);
  const isOff = (node: IBlueprintNodeDoc): boolean => off.has(namespaceOfReference(node.reference) ?? '');
  const prune = <N extends IBlueprintNodeDoc>(node: N): N => {
    const children = node.children ?? [];
    const kept = standIn
      ? children.map((child) => (isOff(child) ? standIn(child) : prune(child)))
      : children.filter((child) => !isOff(child)).map(prune);
    return kept.length === children.length && kept.every((child, i) => child === children[i]) ? node : { ...node, children: kept };
  };
  return prune(doc);
}
