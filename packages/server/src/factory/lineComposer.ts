import type { ILineInstruction } from '@mosetta/router/core';
import { ServerProtocolError } from '../errors';
import type { ServerTiming } from '../serverTiming';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IWorkerCode, TWorkerModule } from '../types';
import type { ArtifactStore } from './artifactStore';
import { buildWorkerCode } from './recomposeCodec';
import { ARTIFACT_LRU, COMPOSE_WAIT_MS } from './shared';
import type { StoreResolver } from './shared';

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

/**
 * Coordinates cold-start isolate composition so concurrent requests for the same isolate name
 * coalesce rather than composing duplicate bundles, and tracks verified materialized assets.
 */
export class LineCompositionCache {
  private readonly composed = new Set<string>();

  private readonly materialized = new Map<string, readonly IMaterializedStoreAsset[]>();

  private readonly composing = new Map<string, number>();

  constructor(private readonly store: ArtifactStore) {}

  assetsFor(name: string): readonly IMaterializedStoreAsset[] {
    return this.materialized.get(name) ?? [];
  }

  async prepare(
    name: string,
    ctx: {
      readonly iso: ILineInstruction;
      readonly resolver: StoreResolver;
      readonly epoch: string;
      readonly extraModules: Record<string, TWorkerModule> | null;
      readonly timing: ServerTiming | null;
    },
  ): Promise<Record<string, TWorkerModule> | Response | null> {
    if (this.composed.has(name)) return null;
    const step = (): Promise<Record<string, TWorkerModule> | Response | null> => this.composeCoalesced(name, ctx);
    const composed = await (ctx.timing ? ctx.timing.measure('compose', step) : step());
    if (composed instanceof Response || composed === null) return composed;
    return mergeExtraModules(composed, ctx.extraModules);
  }

  createWorkerCodeFactory(
    name: string,
    ctx: {
      readonly iso: ILineInstruction;
      readonly resolver: StoreResolver;
      readonly epoch: string;
      readonly extraModules: Record<string, TWorkerModule> | null;
      readonly ready: Record<string, TWorkerModule> | null;
      readonly assets: readonly IMaterializedStoreAsset[];
      readonly outbound: unknown;
    },
  ): () => Promise<IWorkerCode> {
    return async (): Promise<IWorkerCode> => {
      let composedModules = ctx.ready;
      if (!composedModules) {
        const reloaded = await this.store.compose(ctx.iso, ctx.resolver, ctx.epoch);
        if (reloaded instanceof Response) {
          throw new ServerProtocolError({ appErrorType: 'COMPOSITION_FAILED', message: `composition failed (${reloaded.status})`, status: 502 });
        }
        if (JSON.stringify(this.store.assetsOf(reloaded)) !== JSON.stringify(ctx.assets)) {
          this.composed.delete(name);
          this.materialized.delete(name);
          throw new ServerProtocolError({ appErrorType: 'MATERIALIZED_ASSETS_CHANGED', message: 'Materialized source assets changed during code reload', status: 502 });
        }
        composedModules = mergeExtraModules(reloaded, ctx.extraModules);
      }
      return buildWorkerCode(ctx.iso, composedModules, ctx.outbound);
    };
  }

  private async composeCoalesced(
    name: string,
    ctx: { readonly iso: ILineInstruction; readonly resolver: StoreResolver; readonly epoch: string },
  ): Promise<Record<string, TWorkerModule> | Response | null> {
    const since = this.composing.get(name);
    if (since !== undefined) {
      while (this.composing.get(name) === since && Date.now() - since < COMPOSE_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (this.composed.has(name)) return null;
    }
    const mine = Date.now();
    this.composing.set(name, mine);
    try {
      const result = await this.store.compose(ctx.iso, ctx.resolver, ctx.epoch);
      if (!(result instanceof Response)) {
        this.materialized.set(name, this.store.assetsOf(result));
        this.composed.add(name);
        if (this.composed.size > ARTIFACT_LRU) {
          const first = this.composed.values().next().value!;
          this.composed.delete(first);
          this.materialized.delete(first);
        }
      }
      return result;
    } finally {
      if (this.composing.get(name) === mine) this.composing.delete(name);
    }
  }
}
