// RUNNING A LINE: an isolate composed for its instruction (its modules fetched at once, checked
// against their integrities, with the glue), loaded through the Worker Loader under a name of its
// code, its grants in its env — and run, learning on the way, replaying once in the grown composition.
import { RECOMPOSE_HEADER, RECOMPOSE_REFS_HEADER } from '@mosetta/router/core';
import type { ILineInstruction, IArtifactRef } from '@mosetta/router/core';
import type { IStoreConnector } from '@mosetta/stores';
import { LruCache } from '../internal/lruCache';
import { artifactPath, closureHash } from '../router/closure';
import type { ServerTiming } from '../serverTiming';
import type { IResponseCache, IWorkerLoader, TWorkerModule } from '../types';
import { ArtifactStore } from './artifactStore';
import type { IComposeAssetsOptions } from './artifactStore';
import { LineCompositionCache } from './lineComposer';
import { buildInvocationBindings, buildIsolateName, computeRuntimeIdentity, parseRecomposeRefs, parseRecomposeTar } from './recomposeCodec';
import {
  ARTIFACT_LRU,
  RECOMPOSE_MAX_BYTES,
  RECOMPOSE_REFS_MAX_BYTES,
  engineOf,
  isLiveSite,
  isSiteIsolate,
  msg,
  readCapped,
  siteOf,
  sriOf,
  text,
} from './shared';
import type { IGrants, ILocated, IPrivateDescriptor, StoreResolver } from './shared';
import type { SiteKnowledge } from './siteKnowledge';

export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';

// These immutable Cabinet renderers retain the first request's store capability in module state.
const REQUEST_LOCAL_CABINET_RENDERERS = new Set(['_ns_cabinet_t_ssr_n_main_v_0_0_34', '_ns_cabinet_t_ssr_n_main_v_0_0_41']);

/** Options for running a line with recomposition-by-reference / tar learning support. */
export interface IRunLearningOptions {
  readonly iso: ILineInstruction;
  readonly replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request;
  readonly flags: { readonly engine?: string | null };
  readonly resolver: StoreResolver;
  readonly selector: string;
  readonly epoch: string;
  readonly registry: readonly IStoreConnector[];
  readonly grants: IGrants;
  readonly timing: ServerTiming;
  readonly look?: string | null;
}

interface IRunLineInput {
  readonly iso: ILineInstruction;
  readonly request: Request;
  readonly resolver: StoreResolver;
  readonly selector: string;
  readonly epoch: string;
  readonly registry: readonly IStoreConnector[];
  readonly grants: IGrants;
  readonly extraModules: Record<string, TWorkerModule> | null;
  readonly timing: ServerTiming | null;
  readonly extraKey: string | null;
}

export class LineRunner {
  private readonly loader: IWorkerLoader | null;

  private readonly scope: string;

  private readonly knowledge: SiteKnowledge;

  private readonly store: ArtifactStore;

  private readonly compositions: LineCompositionCache;

  private runtimeKey: string | null = null;

  private readonly learned = new LruCache<string, Set<string>>(ARTIFACT_LRU);

  constructor(
    ...args: [loader: IWorkerLoader | null, scope: string, fetchImpl: typeof fetch, mosaicCache: IResponseCache | null, knowledge: SiteKnowledge]
  ) {
    const [loader, scope, _fetchImpl, mosaicCache, knowledge] = args;
    this.loader = loader;
    this.scope = scope;
    this.knowledge = knowledge;
    this.store = new ArtifactStore(scope, mosaicCache);
    this.compositions = new LineCompositionCache(this.store);
  }

  private async runtimeIdentity(): Promise<string> {
    this.runtimeKey ??= await computeRuntimeIdentity();
    return this.runtimeKey;
  }

  /** Runs a line and handles at most one recomposition hop (by reference for sites, by tar for actions). */
  async runLearning(options: IRunLearningOptions): Promise<Response> {
    const { iso, replay, flags, resolver, selector, epoch, registry, grants, timing, look = null } = options;
    const catalogAt = look ? `${selector}|${look}` : selector;
    const learnedKey = isSiteIsolate(iso) ? `${this.scope}|${catalogAt}:${epoch}:${siteOf(iso.cacheId)}` : null;
    const learnedNow = learnedKey ? await this.learnedModules({ key: learnedKey, resolver, epoch, catalogAt }) : null;
    const first = await this.executeLine({
      iso, request: replay(flags), resolver, selector, epoch, registry, grants,
      extraModules: learnedNow?.modules ?? null, timing, extraKey: learnedNow?.key ?? null,
    });
    if (learnedKey && first.headers.has(RECOMPOSE_REFS_HEADER)) {
      return this.replayLearnedRefs(first, options, { learnedKey, catalogAt });
    }
    if (!first.headers.has(RECOMPOSE_HEADER)) return first;
    return this.replayTarRecompose(first, options);
  }

  private async replayLearnedRefs(
    first: Response,
    options: IRunLearningOptions,
    ctx: { readonly learnedKey: string; readonly catalogAt: string },
  ): Promise<Response> {
    let ids: string[];
    try {
      ids = this.parseRecomposeRefs(new TextDecoder().decode(await readCapped(first, RECOMPOSE_REFS_MAX_BYTES)));
    } catch (caught) {
      // fallback: invalid recompose-refs body from isolate returns 502 instead of crashing the gate
      return text(502, `mosetta factory gate: bad recompose request (${msg(caught)})`);
    }
    const known = this.learned.peek(ctx.learnedKey) ?? new Set<string>();
    for (const id of ids) known.add(id);
    this.learned.set(ctx.learnedKey, known);
    const grown = await this.learnedModules({ key: ctx.learnedKey, resolver: options.resolver, epoch: options.epoch, catalogAt: ctx.catalogAt });
    options.timing.add('recompose', 0, `learned=${grown?.ids.length ?? 0}`);
    const second = await this.executeLine({
      iso: options.iso, request: options.replay({ ...options.flags, recomposed: true }), resolver: options.resolver,
      selector: options.selector, epoch: options.epoch, registry: options.registry, grants: options.grants,
      extraModules: grown?.modules ?? null, timing: options.timing, extraKey: grown?.key ?? null,
    });
    if (second.headers.has(RECOMPOSE_REFS_HEADER) || second.headers.has(RECOMPOSE_HEADER)) {
      return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
    }
    return second;
  }

  private async replayTarRecompose(first: Response, options: IRunLearningOptions): Promise<Response> {
    if (!options.iso.cacheId.startsWith('sa:')) {
      await first.body?.cancel();
      return text(502, 'mosetta factory gate: a recomposition with code comes from a server action only');
    }
    let extra: Record<string, TWorkerModule>;
    try {
      extra = this.parseRecompose(await readCapped(first, RECOMPOSE_MAX_BYTES));
    } catch (caught) {
      // fallback: malformed tar recomposition payload from isolate returns 502
      return text(502, `mosetta factory gate: bad recompose payload (${msg(caught)})`);
    }
    const second = await this.executeLine({
      iso: options.iso, request: options.replay({ ...options.flags, recomposed: true }), resolver: options.resolver,
      selector: options.selector, epoch: options.epoch, registry: options.registry, grants: options.grants,
      extraModules: extra, timing: options.timing, extraKey: null,
    });
    if (second.headers.has(RECOMPOSE_HEADER)) {
      return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
    }
    return second;
  }

  parseRecomposeRefs(body: string): string[] {
    return parseRecomposeRefs(body);
  }

  parseRecompose(bytes: Uint8Array): Record<string, TWorkerModule> {
    return parseRecomposeTar(bytes);
  }

  async learnedModules(options: {
    readonly key: string;
    readonly resolver: StoreResolver;
    readonly epoch: string;
    readonly catalogAt: string;
  }): Promise<{ modules: Record<string, TWorkerModule>; key: string; ids: string[] } | null> {
    const known = this.learned.peek(options.key);
    if (!known || known.size === 0) return null;
    const ids = [...known].sort();
    const catalog = this.knowledge.keptCatalog(options.catalogAt);
    const codes = await Promise.all(ids.map(async (id) => {
      const { integrity, provider } = catalog[id] ?? {};
      const located = options.resolver.locate({ store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) });
      return located ? this.artifact(located, options.epoch) : null;
    }));
    const modules: Record<string, TWorkerModule> = {};
    const kept: string[] = [];
    ids.forEach((id, i) => {
      const code = codes[i];
      if (code === null) {
        known.delete(id);
        return;
      }
      modules[`${id}.js`] = code;
      kept.push(id);
    });
    return kept.length ? { modules, key: closureHash(kept), ids: kept } : null;
  }

  async runLine(
    ...args: [
      iso: ILineInstruction,
      request: Request,
      resolver: StoreResolver,
      selector: string,
      epoch: string,
      registry: readonly IStoreConnector[],
      grants: IGrants,
      extraModules?: Record<string, TWorkerModule> | null,
      timing?: ServerTiming | null,
      extraKey?: string | null,
    ]
  ): Promise<Response> {
    const [iso, request, resolver, selector, epoch, registry, grants, extraModules = null, timing = null, extraKey = null] = args;
    return this.executeLine({ iso, request, resolver, selector, epoch, registry, grants, extraModules, timing, extraKey });
  }

  private async executeLine(input: IRunLineInput): Promise<Response> {
    const { iso, request, resolver, selector, epoch, registry, grants, extraModules, timing, extraKey } = input;
    if (Object.prototype.hasOwnProperty.call(iso.modules, 'index.js') || Object.prototype.hasOwnProperty.call(iso.sources ?? {}, 'index.js')) {
      return text(502, 'mosetta factory gate: "index.js" is reserved for the glue');
    }
    const name = await buildIsolateName({
      scope: this.scope, selector, epoch, iso, request, resolver, grants, extraModules, extraKey, runtimeId: await this.runtimeIdentity(),
    });
    const prepared = await this.compositions.prepare(name, { iso, resolver, epoch, extraModules, timing });
    if (prepared instanceof Response) return prepared;
    const assets = this.compositions.assetsFor(name);
    const workerCode = this.compositions.createWorkerCodeFactory(name, {
      iso, resolver, epoch, extraModules, ready: prepared, assets, outbound: grants.outbound,
    });
    const loader = this.loader!;
    const loadOnce = isLiveSite(iso) && REQUEST_LOCAL_CABINET_RENDERERS.has(engineOf(iso.cacheId));
    const workerName = `${name}+assets:${await sriOf(JSON.stringify(assets))}`;
    const isolate = loadOnce && loader.load
      ? loader.load(await workerCode())
      : loader.get(loadOnce ? `${workerName}+request:${crypto.randomUUID()}` : workerName, workerCode);
    try {
      const bindings = buildInvocationBindings({ iso, request, registry, grants, assets });
      const run = () => isolate.getEntrypoint(undefined, { props: { bindings } }).fetch(request);
      return await (timing ? timing.measure('render', run) : run());
    } catch (caught) {
      // fallback: isolate startup/runtime crash becomes 502 rather than crashing the shared gate
      return text(502, `mosetta factory gate: line ${iso.cacheId} failed (${msg(caught)})`);
    }
  }

  compose(iso: ILineInstruction, resolver: StoreResolver, epoch: string): Promise<Record<string, TWorkerModule> | Response> {
    return this.store.compose(iso, resolver, epoch);
  }

  describe(ref: IArtifactRef, resolver: StoreResolver, epoch: string): Promise<IPrivateDescriptor | null> {
    return this.store.describe(ref, resolver, epoch);
  }

  composeAssets(options: IComposeAssetsOptions): Promise<string | null> {
    return this.store.composeAssets(options);
  }

  artifactBytes(located: ILocated, epoch: string): Promise<ArrayBuffer | null> {
    return this.store.artifactBytes(located, epoch);
  }

  artifact(located: ILocated, epoch: string): Promise<string | null> {
    return this.store.artifact(located, epoch);
  }

  artifactOrThrow(located: ILocated, epoch: string): Promise<string | null> {
    return this.store.artifactOrThrow(located, epoch);
  }
}
