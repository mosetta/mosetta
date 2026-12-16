import { Errors } from '@mosetta/core';
import { createModuleLoader } from '@mosetta/runtime/loader';
import type { IModuleLoader, TFactoryRegistry } from '@mosetta/runtime/loader';
import { formatTileId, isDepId, parseBlueprintRef, parseDepId } from '@mosetta/runtime/naming';
import { ServerProtocolError } from '../errors';
import { withOptionalSlash } from '../internal/httpHelpers';
import { canonicalDepSpecifier, collectSsrRefs, isCssEntityId, isRuntimeSubstitutedId, resolveClosure } from '../router/closure';
import { fullGraphOf, tileDescriptorsOf } from '../scriptEntries';
import type { TTileDescriptors } from '../scriptEntries';
import { brandOfId } from '../tileHosts';
import type { IBlueprint } from '../types';
import type { IAlignedPage } from '../versionAlignment';
import type { IHeldModule, ILineTileDescriptor, ILinkedClosure, ISiteLineEnv, ISsrBinding, ITileHostSnapshot } from './types';

const CATALOG_MODULE_RE = /^[A-Za-z0-9_.-]+\.js$/;

/** Computes the effective SSR module closure for an aligned page, excluding CSS and runtime-substituted packages. */
export function linkIdsOf(view: IAlignedPage<IBlueprint>): string[] {
  return resolveClosure(collectSsrRefs(view.doc as { ssr?: unknown }), view.graph)
    .filter((id) => !isCssEntityId(id) && !isRuntimeSubstitutedId(id));
}

/** Resolves secondary tile host bases and per-entity/per-namespace base lookups from provider snapshots. */
export function tileHostBasesOf(
  providers: readonly ITileHostSnapshot[],
  catalog: TTileDescriptors,
): Pick<ILineTileDescriptor, 'tileHostBases' | 'baseOf' | 'baseOfNamespace'> {
  const tileHostBases: Record<string, string> = {};
  for (const p of providers.slice(1)) {
    if (typeof p.key === 'string' && typeof p.publicBase === 'string' && !(p.key in tileHostBases)) {
      tileHostBases[p.key] = withOptionalSlash(p.publicBase);
    }
  }
  const namespaces = new Map<string, string>();
  for (const entity of Object.values(catalog)) {
    const ns = entity.provider ? brandOfId(entity.id) : null;
    if (ns && ns !== 'package' && !namespaces.has(ns)) namespaces.set(ns, entity.provider!);
  }
  const baseOfKey = (key: string | undefined): string | undefined => (key && Object.hasOwn(tileHostBases, key) ? tileHostBases[key] : undefined);
  const hostBase = withOptionalSlash(providers[0]?.publicBase ?? '') || undefined;
  return {
    tileHostBases,
    baseOf: (id) => {
      const entry = catalog[id];
      if (!entry) return undefined;
      return entry.provider ? baseOfKey(entry.provider) : hostBase;
    },
    baseOfNamespace: (ns) => baseOfKey(namespaces.get(ns)),
  };
}

/** Builds a WeakMap-memoized loader for the isolate's catalog module or inline provider snapshot. */
export function createTileDescriptorLoader(): (env: ISiteLineEnv | undefined) => Promise<ILineTileDescriptor> {
  const catalogs = new WeakMap<object, Promise<ILineTileDescriptor>>();
  const noEnv = {};
  return (env: ISiteLineEnv | undefined): Promise<ILineTileDescriptor> => {
    const key = env ?? noEnv;
    let kept = catalogs.get(key);
    if (!kept) {
      kept = (async (): Promise<ILineTileDescriptor> => {
        let entities: readonly unknown[] = (env?.PROVIDERS ?? []).flatMap((p) => p.modules ?? []);
        const name = env?.CATALOG_MODULE;
        if (typeof name === 'string' && CATALOG_MODULE_RE.test(name)) {
          const specifier = `./${name}`;
          const loaded = (await import(specifier)) as { default?: unknown };
          if (Array.isArray(loaded.default)) entities = loaded.default;
        }
        const catalog = tileDescriptorsOf(entities);
        return { catalog, graph: fullGraphOf(catalog), ...tileHostBasesOf(env?.PROVIDERS ?? [], catalog) };
      })();
      catalogs.set(key, kept);
      kept.catch(() => catalogs.delete(key));
    }
    return kept;
  };
}

/** Options for constructing a `ClosureLinker`. */
export interface IClosureLinkerOptions {
  readonly binding: ISsrBinding;
  /** Pre-registered factories for an in-memory composition without native sibling imports. */
  readonly registry?: TFactoryRegistry;
  readonly base: string;
  readonly versions: unknown;
  readonly baseOf?: (id: string) => string | undefined;
}

/** Resolves a held module by canonical tile ID or shorthand blueprint reference (`<pkg>@<ver>/<tile>`). */
export function heldModuleOf(held: ReadonlyMap<string, IHeldModule>, ref: unknown): IHeldModule | undefined {
  if (typeof ref !== 'string') return undefined;
  const hit = held.get(ref);
  if (hit) return hit;
  const parsed = parseBlueprintRef(ref);
  return parsed ? held.get(formatTileId(parsed)) : undefined;
}

/**
 * Shares successful loads within a version policy. Each render receives its own closure
 * so retries cannot change an in-flight render's errors or expose another page's tiles.
 */
export class ClosureLinker {
  private readonly loader: IModuleLoader;

  private readonly imported = new Set<string>();

  private readonly loaded = new Map<string, IHeldModule>();

  private queue: Promise<void> = Promise.resolve();

  constructor(options: IClosureLinkerOptions) {
    const substitutions = new Map<string, Record<string, unknown>>();
    for (const [specifier, ns] of Object.entries(options.binding.substitutions)) {
      const parsed = parseDepId(specifier);
      const key = parsed ? canonicalDepSpecifier(parsed) : canonicalDepSpecifier(specifier);
      substitutions.set(key, (ns ?? {}) as Record<string, unknown>);
    }
    if (options.registry) {
      for (const id of Object.keys(options.registry)) this.imported.add(id);
    }
    this.loader = createModuleLoader({
      registry: options.registry,
      base: options.base,
      config: options.versions,
      substitutions,
      baseOf: options.baseOf,
      warn: () => undefined,
    });
  }

  /** Links `ids` sequentially alongside any previously linked modules and resolves the root's app. */
  link(ids: readonly string[], rootRef: unknown): Promise<ILinkedClosure> {
    const run = this.queue.then(() => this.linkNow(ids, rootRef));
    // Keep only the ordering barrier, never the previous render or its errors.
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async linkNow(ids: readonly string[], rootRef: unknown): Promise<ILinkedClosure> {
    for (const id of ids) {
      if (this.imported.has(id)) continue;
      // Built via a variable so esbuild leaves it as a native isolate module import.
      const specifier = `./${id}.js`;
      await import(specifier);
      this.imported.add(id);
    }
    const held = new Map<string, IHeldModule>();
    for (const id of ids) {
      if (isDepId(id) || held.has(id)) continue;
      held.set(id, this.loaded.get(id) ?? await this.loadTile(id));
    }
    const root = heldModuleOf(held, rootRef);
    if (root?.error) throw root.error;
    if (root && typeof (root.module as { Component?: unknown } | undefined)?.Component !== 'function') {
      throw new ServerProtocolError({
        appErrorType: 'SSR_TILE_LINK_FAILED',
        message: `Missing root Component on [${root.reference}]`,
        details: { reference: root.reference },
      });
    }
    return {
      app: root ? root.module as { Component: unknown } : null,
      holder: { getModule: (ref: string) => heldModuleOf(held, ref) },
    };
  }

  private async loadTile(id: string): Promise<IHeldModule> {
    try {
      const ns = await this.loader.import(id);
      const tile = { reference: id, module: ns.default };
      this.loaded.set(id, tile);
      return tile;
    } catch (caught) {
      // fallback: only this render sees the failure, via the tile error boundary.
      const error = new ServerProtocolError({
        appErrorType: 'SSR_TILE_LINK_FAILED',
        message: `Failed to link tile [${id}]`,
        details: { reference: id },
        parentError: Errors.toError(caught),
      });
      return { reference: id, error };
    }
  }
}
