// RUNNING A LINE: an isolate composed for its instruction (its modules fetched at once, checked
// against their integrities, with the glue), loaded through the Worker Loader under a content-addressed
// name of its code and trust tier — and run with per-invocation bindings, learning on the way, replaying
// once in the grown composition.
import { extractPackageVersionsFromRefs } from '@mosetta/core/catalog';
import { ISOLATE_ENTRY_MODULE, RECOMPOSE_REFS_HEADER } from '@mosetta/router/core';
import type { ILineInstruction, IArtifactRef } from '@mosetta/router/core';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import type { IStoreConnector, StoreConnectors } from '@mosetta/stores';
import { LruCache } from '../internal/lruCache';
import type { IPreviewOverride } from '../previewOverride';
import { artifactPath, isCssEntityId, isRuntimeSubstitutedId } from '../router/closure';
import type { ServerTiming } from '../serverTiming';
import type { IResponseCache, IRuntimeContextTarget, IWorkerLoader, TWorkerModule } from '../types';
import { actionBundleSourceIdentity } from './actionBundle';
import type { IActionBundle } from './actionBundle';
import { ArtifactStore } from './artifactStore';
import type { IComposeAssetsOptions } from './artifactStore';
import { LineCompositionCache } from './lineComposer';
import type { TExtraModulesLoader } from './lineComposer';
import { buildInvocationBindings, computeRuntimeIdentity, extraModulesSuffix, parseRecomposeRefs } from './recomposeCodec';
import { ARTIFACT_LRU, RECOMPOSE_REFS_MAX_BYTES, isLiveSite, isSiteIsolate, msg, readCapped, siteOf, text } from './shared';
import type { IGrants, ILocated, IPrivateDescriptor, StoreResolver } from './shared';
import type { SiteKnowledge } from './siteKnowledge';
import { dispatchLine } from './dispatchLine';
import { instructionSourceIdentity } from './sourceIdentity';

export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';

/** Options for running a line with recomposition-by-reference learning support. */
export interface IRunLearningOptions {
  readonly iso: ILineInstruction;
  readonly actionBundle?: IActionBundle | null;
  readonly replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request;
  readonly flags: { readonly engine?: string | null };
  readonly resolver: StoreResolver;
  readonly selector: string;
  readonly epoch: string;
  readonly registry: readonly IStoreConnector[];
  readonly grants: IGrants;
  readonly timing: ServerTiming;
  readonly look?: string | null;
  readonly variantKey?: string;
  readonly disabled?: readonly string[];
  readonly manager?: StoreConnectors;
  readonly override?: IPreviewOverride | null;
  readonly runtimeTarget?: IRuntimeContextTarget;
}

type TRunLineInput = Pick<IRunLearningOptions, 'iso' | 'resolver' | 'selector' | 'epoch' | 'registry' | 'grants' | 'runtimeTarget'> & {
  readonly actionBundle: IActionBundle | null;
  readonly request: Request;
  readonly extraModules: Record<string, TWorkerModule> | null;
  readonly timing: ServerTiming | null;
  readonly extraKey: string | null;
  readonly loadExtraModules?: TExtraModulesLoader | null;
};

type TLearnedOptions = { readonly key: string; readonly catalogAt: string; readonly resolver: StoreResolver; readonly epoch: string }
  & Partial<Pick<IRunLearningOptions, 'disabled' | 'manager' | 'registry' | 'selector' | 'override'>>;

interface ILearnedEntry { readonly ids: readonly string[]; readonly key: string | null }

const allRefsPinned = (refs: readonly IArtifactRef[]): boolean => refs.length > 0 && refs.every((ref) => Boolean(ref.integrity));

function disabledOf(options: IRunLearningOptions): readonly string[] {
  const source = options.disabled?.length ? options.disabled : options.iso.data?.DISABLED_NAMESPACES;
  return Array.isArray(source) ? [...new Set(source.filter((v): v is string => typeof v === 'string'))].sort() : [];
}

function isDisconnectedRef(id: string, disabled: readonly string[]): boolean {
  if (!disabled.length) return false;
  const parsed = parseBlueprintRef(id);
  return parsed !== null && disabled.includes(parsed.pkg);
}

export class LineRunner {
  private readonly loader: IWorkerLoader | null;

  private readonly scope: string;

  private readonly knowledge: SiteKnowledge;

  private readonly store: ArtifactStore;

  private readonly compositions: LineCompositionCache;

  private runtimeKey: string | null = null;

  private readonly learned = new LruCache<string, ILearnedEntry>(ARTIFACT_LRU);

  constructor(...args: [loader: IWorkerLoader | null, scope: string, fetchImpl: typeof fetch, mosaicCache: IResponseCache | null, knowledge: SiteKnowledge]) {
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

  private async compositionKeyOf(input: TRunLineInput): Promise<string> {
    const { iso, actionBundle, resolver, selector, epoch, grants, extraModules, extraKey } = input;
    const out = iso.cacheId.startsWith('sa:') && grants.outbound ? '1' : '0';
    if (actionBundle && Object.keys(actionBundle.tiles).length > 1) {
      const src = await actionBundleSourceIdentity(actionBundle, resolver);
      const epochPart = allRefsPinned(Object.values(actionBundle.tiles)) ? '' : `:${epoch}`;
      return `sa-bundle:${actionBundle.trustedSystem ? 'sys' : this.scope}:${actionBundle.release}:${src}${epochPart}:out=${out}`;
    }
    if (iso.cacheId.startsWith('sa:')) {
      const src = await instructionSourceIdentity(iso, resolver);
      const epochPart = allRefsPinned(Object.values(iso.modules)) ? '' : `:${epoch}`;
      return `sa-single:${actionBundle?.trustedSystem ? 'sys' : this.scope}:${iso.cacheId}:${src}${epochPart}:out=${out}`;
    }
    const suffix = (extraModules !== null || Boolean(input.loadExtraModules)) && extraKey !== null
      ? `+rl:${extraKey}`
      : await extraModulesSuffix(extraModules, extraKey);
    return `site:${this.scope}|${selector}:${epoch}:${iso.cacheId}${suffix}`;
  }

  /** Runs a line and handles at most one recomposition-by-reference hop for site isolates. */
  async runLearning(options: IRunLearningOptions): Promise<Response> {
    // A site normally preloads the union of every page's siblings. With slot switches the
    // renderer must prune first. Let the usual recompose pass ask for just the selected JS,
    // keeping learned modules separate even on private visits and cold cache misses.
    if (options.variantKey && isLiveSite(options.iso)) {
      const entry = options.iso.modules[ISOLATE_ENTRY_MODULE];
      const iso = { ...options.iso, cacheId: options.iso.cacheId + '+slots', modules: { [ISOLATE_ENTRY_MODULE]: entry } };
      return this.runSelectedLine({ ...options, iso });
    }
    return this.runSelectedLine(options);
  }

  private async runSelectedLine(options: IRunLearningOptions): Promise<Response> {
    const { iso, actionBundle = null, replay, flags, resolver, selector, epoch, registry, grants, timing, look = null, manager, override = null } = options;
    const disabled = disabledOf(options);
    const disabledPart = disabled.length ? `:off=${disabled.join(',')}` : '';
    const catalogAt = look ? `${selector}|${look}` : selector;
    const learnedKey = isSiteIsolate(iso) ? `${this.scope}|${catalogAt}:${epoch}:${siteOf(iso.cacheId)}${disabledPart}${options.variantKey ?? ''}` : null;
    const known = learnedKey ? this.learned.get(learnedKey) : undefined;
    const loadExtraModules = known && learnedKey
      ? () => this.learnedModules({ key: learnedKey, resolver, epoch, catalogAt, disabled, manager, registry, selector, override }, known)
      : null;
    const first = await this.executeLine({
      iso, actionBundle, request: replay(flags), resolver, selector, epoch, registry, grants, timing,
      extraModules: null, extraKey: known?.key ?? null, loadExtraModules, runtimeTarget: options.runtimeTarget,
    });
    return learnedKey && first.headers.has(RECOMPOSE_REFS_HEADER)
      ? this.replayLearnedRefs(first, options, { learnedKey, catalogAt, disabled })
      : first;
  }

  private async replayLearnedRefs(
    first: Response,
    options: IRunLearningOptions,
    ctx: { readonly learnedKey: string; readonly catalogAt: string; readonly disabled: readonly string[] },
  ): Promise<Response> {
    let ids: string[];
    try {
      ids = this.parseRecomposeRefs(new TextDecoder().decode(await readCapped(first, RECOMPOSE_REFS_MAX_BYTES)));
    } catch (caught) {
      // fallback: invalid recompose-refs body from isolate returns 502 instead of crashing the gate
      return text(502, `mosetta factory gate: bad recompose request (${msg(caught)})`);
    }
    // Keep each request's module set stable while a different request learns more siblings.
    const previous = this.learned.peek(ctx.learnedKey);
    const entry = { ids: [...new Set([...(previous?.ids ?? []), ...ids])].sort(), key: null };
    this.learned.set(ctx.learnedKey, entry);
    const grown = await this.learnedModules({
      key: ctx.learnedKey, resolver: options.resolver, epoch: options.epoch, catalogAt: ctx.catalogAt,
      disabled: ctx.disabled, manager: options.manager, registry: options.registry, selector: options.selector, override: options.override ?? null,
    }, entry);
    options.timing.add('recompose', 0, `learned=${grown?.ids.length ?? 0}`);
    const second = await this.executeLine({
      iso: options.iso, actionBundle: options.actionBundle ?? null, request: options.replay({ ...options.flags, recomposed: true }),
      resolver: options.resolver, selector: options.selector, epoch: options.epoch, registry: options.registry, grants: options.grants,
      extraModules: grown?.modules ?? null, timing: options.timing, extraKey: grown?.key ?? null, runtimeTarget: options.runtimeTarget,
    });
    return second.headers.has(RECOMPOSE_REFS_HEADER) ? text(502, 'mosetta factory gate: recompose hop limit (1) exceeded') : second;
  }

  parseRecomposeRefs(body: string): string[] {
    return parseRecomposeRefs(body);
  }

  async learnedModules(options: TLearnedOptions, entry: ILearnedEntry): Promise<{ modules: Record<string, TWorkerModule>; key: string; ids: string[] } | null> {
    const { ids } = entry;
    const disabled = options.disabled ?? [];
    let catalog = this.knowledge.keptCatalog(options.catalogAt, options.epoch);
    if (Object.keys(catalog).length === 0 && options.manager && options.registry && options.selector) {
      const reloaded = await this.knowledge.tileDescriptorFor({
        manager: options.manager, registry: options.registry, selector: options.selector,
        epoch: options.epoch, override: options.override ?? null, neededVersions: extractPackageVersionsFromRefs(ids),
      });
      if (reloaded) catalog = reloaded.catalog;
    }
    const codes = await Promise.all(ids.map(async (id) => {
      if (isCssEntityId(id) || isRuntimeSubstitutedId(id) || isDisconnectedRef(id, disabled) || !Object.prototype.hasOwnProperty.call(catalog, id)) return null;
      const { integrity, provider } = catalog[id];
      const located = options.resolver.locate({ store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) });
      return located ? this.artifact(located, options.epoch) : null;
    }));
    const modules: Record<string, TWorkerModule> = {};
    const kept: string[] = [];
    ids.forEach((id, i) => {
      if (codes[i] === null) return;
      modules[`${id}.js`] = codes[i]!;
      kept.push(id);
    });
    // Only publish a complete snapshot. A late read cannot evict a newer, wider set.
    if (!kept.length) {
      if (this.learned.peek(options.key) === entry) this.learned.delete(options.key);
      return null;
    }
    const key = await extraModulesSuffix(modules, null);
    if (this.learned.peek(options.key) === entry && key !== entry.key) this.learned.set(options.key, { ids: kept, key });
    return { modules, key, ids: kept };
  }

  async runLine(...args: [iso: ILineInstruction, request: Request, resolver: StoreResolver, selector: string, epoch: string, registry: readonly IStoreConnector[], grants: IGrants, extraModules?: Record<string, TWorkerModule> | null, timing?: ServerTiming | null, extraKey?: string | null, actionBundle?: IActionBundle | null, runtimeTarget?: IRuntimeContextTarget | null]): Promise<Response> {
    const [iso, request, resolver, selector, epoch, registry, grants, extraModules = null, timing = null, extraKey = null, actionBundle = null, runtimeTarget = null] = args;
    return this.executeLine({ iso, actionBundle, request, resolver, selector, epoch, registry, grants, extraModules, timing, extraKey, runtimeTarget: runtimeTarget ?? undefined });
  }

  private reportAdmission(request: Request, grants: IGrants): void {
    if (!grants.onWorkerDecision) return;
    try {
      const reason = this.loader?.takeAdmission?.(request);
      if (reason) grants.onWorkerDecision(reason);
    } catch {
      // safe: diagnostics cannot turn a completed action into a failure.
    }
  }

  private async executeLine(input: TRunLineInput): Promise<Response> {
    const { iso, actionBundle, request, resolver, epoch, registry, grants, extraModules, timing, extraKey } = input;
    if (Object.prototype.hasOwnProperty.call(iso.modules, 'index.js') || Object.prototype.hasOwnProperty.call(iso.sources ?? {}, 'index.js')) {
      return text(502, 'mosetta factory gate: "index.js" is reserved for the glue');
    }
    const compositionKey = await this.compositionKeyOf(input);
    const runtimeId = await this.runtimeIdentity();
    const context = {
      scope: this.scope, iso, actionBundle, resolver, epoch, extraModules, extraKey,
      loadExtraModules: input.loadExtraModules, outbound: grants.outbound, runtimeId, timing,
    };
    const prepared = await this.compositions.prepare(compositionKey, context);
    if (prepared instanceof Response) return prepared;
    const workerCode = this.compositions.createWorkerCodeFactory(compositionKey, { ...context, ...prepared });
    try {
      const bindings = buildInvocationBindings({
        iso, request, registry, grants, assets: prepared.assets,
        actionTarget: prepared.isBundled ? actionBundle?.targetId : null,
      });
      const run = () => dispatchLine({
        loader: this.loader!, workerName: prepared.workerName, workerCode, grants, request, bindings,
        ...(input.runtimeTarget ? { runtimeTarget: input.runtimeTarget } : {}),
      });
      const response = await (timing ? timing.measure('render', run) : run());
      this.reportAdmission(request, grants);
      return response;
    } catch (caught) {
      // Preserve client cancellation in host telemetry. A concurrent loader failure still counts as a failure.
      if (request.signal.aborted && caught === request.signal.reason) return text(499, 'Client closed request');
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
