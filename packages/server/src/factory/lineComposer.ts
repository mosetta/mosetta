import type { ILineInstruction } from '@mosetta/router/core';
import { ServerProtocolError } from '../errors';
import { LruCache } from '../internal/lruCache';
import type { ServerTiming } from '../serverTiming';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IWorkerCode, TWorkerModule } from '../types';
import type { IActionBundle } from './actionBundle';
import type { ArtifactStore } from './artifactStore';
import { buildIsolateName, buildWorkerCode } from './recomposeCodec';
import { ARTIFACT_LRU, COMPOSE_WAIT_MS } from './shared';
import type { StoreResolver } from './shared';

/** Lazy loader for recomposed extra modules — invoked only on composition miss or isolate reload. */
export type TExtraModulesLoader = () => Promise<{ readonly modules: Record<string, TWorkerModule>; readonly key: string } | null>;

/** Prepared composition metadata returned by `LineCompositionCache.prepare()`. */
export interface IPreparedComposition {
  readonly ready: Record<string, TWorkerModule> | null;
  readonly workerName: string;
  readonly assets: readonly IMaterializedStoreAsset[];
  readonly isBundled: boolean;
}

interface ICachedComposition {
  readonly workerName: string;
  readonly assets: readonly IMaterializedStoreAsset[];
  readonly admittedTargets: ReadonlySet<string> | null;
  readonly isBundled: boolean;
}

interface IPrepareContext {
  readonly scope: string;
  readonly iso: ILineInstruction;
  readonly actionBundle: IActionBundle | null;
  readonly resolver: StoreResolver;
  readonly epoch: string;
  readonly extraModules: Record<string, TWorkerModule> | null;
  readonly extraKey: string | null;
  readonly loadExtraModules?: TExtraModulesLoader | null;
  readonly outbound: unknown;
  readonly runtimeId: string;
  readonly timing: ServerTiming | null;
}

/** Merges recomposed extra modules into a composed module map without overriding explicit entries. */
export function mergeExtraModules(
  modules: Record<string, TWorkerModule>,
  extraModules: Record<string, TWorkerModule> | null,
): Record<string, TWorkerModule> {
  for (const [extra, mod] of Object.entries(extraModules ?? {})) {
    if (modules[extra] === undefined) modules[extra] = mod;
  }
  return modules;
}

function shouldBundleAction(actionBundle: IActionBundle | null): boolean {
  return actionBundle !== null && Object.keys(actionBundle.tiles).length > 1;
}

function resolveExtraModules(
  extraModules: Record<string, TWorkerModule> | null,
  extraKey: string | null | undefined,
  loadExtraModules: TExtraModulesLoader | null | undefined,
): Promise<{ readonly modules: Record<string, TWorkerModule>; readonly key: string | null } | null> {
  if (extraModules !== null) return Promise.resolve({ modules: extraModules, key: extraKey ?? null });
  return loadExtraModules ? loadExtraModules() : Promise.resolve(null);
}

function canReuseEntry(entry: ICachedComposition | undefined, actionBundle: IActionBundle | null): entry is ICachedComposition {
  if (!entry) return false;
  return !actionBundle || Boolean(entry.admittedTargets?.has(actionBundle.targetId));
}

/**
 * Coordinates cold-start isolate composition so concurrent requests for the same composition key
 * coalesce rather than composing duplicate bundles, and caches content-addressed worker names
 * and verified materialized assets.
 */
export class LineCompositionCache {
  private readonly entries = new LruCache<string, ICachedComposition>(ARTIFACT_LRU);

  private readonly composing = new Map<string, number>();

  constructor(private readonly store: ArtifactStore) {}

  async prepare(compositionKey: string, ctx: IPrepareContext): Promise<IPreparedComposition | Response> {
    const hit = this.entries.get(compositionKey);
    if (canReuseEntry(hit, ctx.actionBundle)) {
      return { ready: null, workerName: hit.workerName, assets: hit.assets, isBundled: hit.isBundled };
    }
    const step = (): Promise<IPreparedComposition | Response> => this.composeCoalesced(compositionKey, ctx);
    return ctx.timing ? ctx.timing.measure('compose', step) : step();
  }

  createWorkerCodeFactory(
    compositionKey: string,
    ctx: IPrepareContext & IPreparedComposition,
  ): () => Promise<IWorkerCode> {
    return async (): Promise<IWorkerCode> => {
      let composedModules = ctx.ready;
      if (!composedModules) {
        const [reloaded, extra] = await Promise.all([
          this.composeModules(ctx.iso, ctx.actionBundle, { resolver: ctx.resolver, epoch: ctx.epoch }),
          resolveExtraModules(ctx.extraModules, ctx.extraKey, ctx.loadExtraModules),
        ]);
        if (reloaded instanceof Response) {
          throw new ServerProtocolError({ appErrorType: 'COMPOSITION_FAILED', message: `composition failed (${reloaded.status})`, status: 502 });
        }
        if (JSON.stringify(this.store.assetsOf(reloaded.modules)) !== JSON.stringify(ctx.assets)) {
          this.entries.delete(compositionKey);
          throw new ServerProtocolError({ appErrorType: 'MATERIALIZED_ASSETS_CHANGED', message: 'Materialized source assets changed during code reload', status: 502 });
        }
        composedModules = mergeExtraModules(reloaded.modules, extra?.modules ?? null);
        if (ctx.loadExtraModules) {
          // The loader has already selected the name. Never bind different code to it after eviction.
          const workerCode = buildWorkerCode(ctx.iso, composedModules, ctx.outbound);
          const name = await buildIsolateName({
            scope: ctx.scope, iso: ctx.iso, workerCode, runtimeId: ctx.runtimeId, extraKey: extra?.key,
          });
          if (name !== ctx.workerName) {
            if (this.entries.peek(compositionKey)?.workerName === ctx.workerName) this.entries.delete(compositionKey);
            throw new ServerProtocolError({ appErrorType: 'COMPOSITION_FAILED', message: 'Site modules changed during code reload', status: 502 });
          }
          return workerCode;
        }
      }
      return buildWorkerCode(ctx.iso, composedModules, ctx.outbound);
    };
  }

  private async composeModules(
    iso: ILineInstruction,
    actionBundle: IActionBundle | null,
    target: { readonly resolver: StoreResolver; readonly epoch: string },
  ): Promise<{ readonly modules: Record<string, TWorkerModule>; readonly admittedTargets: ReadonlySet<string> | null; readonly isBundled: boolean } | Response> {
    if (actionBundle && shouldBundleAction(actionBundle)) {
      return this.store.composeActionBundle(actionBundle, target.resolver, target.epoch);
    }
    const composed = await this.store.compose(iso, target.resolver, target.epoch);
    if (composed instanceof Response) return composed;
    return {
      modules: composed,
      admittedTargets: actionBundle ? new Set([actionBundle.targetId]) : null,
      isBundled: false,
    };
  }

  private async composeCoalesced(compositionKey: string, ctx: IPrepareContext): Promise<IPreparedComposition | Response> {
    const since = this.composing.get(compositionKey);
    if (since !== undefined) {
      while (this.composing.get(compositionKey) === since && Date.now() - since < COMPOSE_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const hit = this.entries.get(compositionKey);
      if (canReuseEntry(hit, ctx.actionBundle)) {
        return { ready: null, workerName: hit.workerName, assets: hit.assets, isBundled: hit.isBundled };
      }
    }
    const mine = Date.now();
    this.composing.set(compositionKey, mine);
    try {
      const [result, loadedExtra] = await Promise.all([
        this.composeModules(ctx.iso, ctx.actionBundle, { resolver: ctx.resolver, epoch: ctx.epoch }),
        resolveExtraModules(ctx.extraModules, ctx.extraKey, ctx.loadExtraModules),
      ]);
      if (result instanceof Response) return result;
      const effectiveExtraKey = loadedExtra?.key ?? null;
      const assets = this.store.assetsOf(result.modules);
      const composedModules = mergeExtraModules(result.modules, loadedExtra?.modules ?? null);
      const workerCode = buildWorkerCode(ctx.iso, composedModules, ctx.outbound);
      const workerName = await buildIsolateName({
        scope: ctx.scope, iso: ctx.iso, actionBundle: ctx.actionBundle,
        workerCode, runtimeId: ctx.runtimeId, extraKey: effectiveExtraKey,
      });
      if (ctx.extraModules !== null || !ctx.loadExtraModules || effectiveExtraKey === ctx.extraKey) {
        this.entries.set(compositionKey, { workerName, assets, admittedTargets: result.admittedTargets, isBundled: result.isBundled });
      }
      return { ready: composedModules, workerName, assets, isBundled: result.isBundled };
    } finally {
      if (this.composing.get(compositionKey) === mine) this.composing.delete(compositionKey);
    }
  }
}
