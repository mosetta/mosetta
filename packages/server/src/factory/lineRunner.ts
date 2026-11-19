// RUNNING A LINE: an isolate composed for its instruction (its modules fetched at once, checked
// against their integrities, with the glue), loaded through the Worker Loader under a name of its
// code, its grants in its env — and run, learning on the way (a site asks for the modules its page
// lacks by reference; any isolate may hand back modules of its own making), the request replayed
// once in the grown composition.
import { COMPOSED_ENV, ISOLATE_ENTRY_MODULE, RECOMPOSE_HEADER, RECOMPOSE_MANIFEST_ENTRY, RECOMPOSE_REFS_HEADER, SITE_ENGINE_ENV, UNIVERSAL_GLUE_SOURCE } from '@mosetta/router/core';
import { artifactPath, closureHash } from '../router/closure';

// the header a host names a project's disconnected distributions in (ADR-0059) — read per request
export { DISABLED_DISTRIBUTIONS_HEADER } from '../siteComposition';
import { parseTar } from '@mosetta/tar';
import { IDENTITY_HEADER, CALLER_OUTBOUND_BINDING, PERSONAL_MEMORY_BINDING, PLATFORM_BINDING, CODE_IO_BINDING } from '@mosetta/server-action/core';
import type { IMaterializedStoreAsset } from '../storeBoundary';
import type { IStoreConnector } from '@mosetta/stores';
import type { ILineInstruction, IArtifactRef } from '@mosetta/router/core';
import type { IResponseCache, IWorkerCode, IWorkerLoader, TWorkerModule } from '../types';
import { ServerTiming } from '../serverTiming';
import { ARTIFACT_LRU, ARTIFACT_STORE_CONTROL, COMPAT_DATE, COMPAT_FLAGS, COMPOSE_WAIT_MS, ENTITY_ID_RE, MODULE_PATH_RE, RECOMPOSE_MAX_BYTES, RECOMPOSE_REFS_MAX, RECOMPOSE_REFS_MAX_BYTES, SAFE_NAME_RE, StoreResolver, asDescriptor, engineOf, errorJson, isLiveSite, isSiteIsolate, msg, readCapped, siteOf, sriOf, text, toBase64 } from './shared';
import { databaseEnv, grantedEnv, secretsEnv } from './shared';
import type { SiteKnowledge } from './siteKnowledge';
import type { IGrants, ILocated, IPrivateDescriptor, TStoreView } from './shared';

import { instructionSourceIdentity } from './sourceIdentity';

class ArtifactIntegrityMismatch extends Error {}

// These immutable Cabinet renderers retain the first request's store capability in module state.
const REQUEST_LOCAL_CABINET_RENDERERS = new Set(['_ns_cabinet_t_ssr_n_main_v_0_0_34', '_ns_cabinet_t_ssr_n_main_v_0_0_41']);

export class LineRunner {
  constructor(
    private readonly loader: IWorkerLoader | null,
    private readonly scope: string,
    private readonly fetchImpl: typeof fetch,
    // the edge cache, where artifacts are kept beside the renders; null — none
    private readonly mosaicCache: IResponseCache | null,
    // what the site is: the catalog a site's learned modules are found in
    private readonly knowledge: SiteKnowledge,
  ) {}

  private readonly artifacts = new Map<string, string>();

  private readonly binaries = new Map<string, ArrayBuffer>();

  private runtimeKey: string | null = null;

  private async runtimeIdentity(): Promise<string> {
    this.runtimeKey ??= toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
      JSON.stringify([UNIVERSAL_GLUE_SOURCE, COMPAT_DATE, COMPAT_FLAGS]),
    )))).slice(0, 22);
    return this.runtimeKey;
  }

  // the isolates this runner composed, by name: a warm one is reached without fetching its code
  // again (the loader holds it; if it dropped it, the loader asks the factory, which composes)
  private readonly composed = new Set<string>();

  private readonly materialized = new Map<string, readonly IMaterializedStoreAsset[]>();

  private readonly compositionAssets = new WeakMap<Record<string, TWorkerModule>, readonly IMaterializedStoreAsset[]>();

  // compositions under way, by isolate name, and since when: a concurrent cold request waits for
  // one to land instead of composing the same isolate again (a publish or a deploy sends every
  // request of a busy site to the same new isolate at once). It waits by LOOKING, not by awaiting
  // the other request's promise: I/O started by one request dies with it — a request cancelled
  // mid-composition would leave every waiter hanging until the runtime kills them
  private readonly composing = new Map<string, number>();

  /**
   * What each site learned by recomposition (ADR-0052): the module ids its pages needed beyond
   * the set the runner composed, by `scope|selector:epoch:site:<engine>` — every later isolate of
   * the site is born with them. A new code epoch starts from nothing (the ids are of that code).
   */
  private readonly learned = new Map<string, Set<string>>();

  /**
   * One isolate's answer, with what it may ask the runner for on the way: a SITE is born with
   * what it learned and asks for what its page lacks BY REFERENCE (ids of the catalog); any
   * isolate may hand modules of its own making back (the tar recomposition of a build action).
   * Either way the request is replayed once in the grown composition (hop = 1).
   */
  async runLearning(
    iso: ILineInstruction,
    replay: (flags: { recomposed?: boolean; engine?: string | null }) => Request,
    flags: { engine?: string | null },
    resolver: StoreResolver,
    selector: string,
    epoch: string,
    registry: readonly IStoreConnector[],
    grants: IGrants,
    timing: ServerTiming,
    // the overrides of a look (ADR-0076): its catalog is its own, and so is what its site learns
    look: string | null = null,
  ): Promise<Response> {
    const catalogAt = look ? `${selector}|${look}` : selector;
    const learnedKey = isSiteIsolate(iso) ? `${this.scope}|${catalogAt}:${epoch}:${siteOf(iso.cacheId)}` : null;
    const learnedNow = learnedKey ? await this.learnedModules(learnedKey, resolver, epoch, catalogAt) : null;
    const first = await this.runLine(iso, replay(flags), resolver, selector, epoch, registry, grants, learnedNow?.modules ?? null, timing, learnedNow?.key ?? null);
    if (learnedKey && first.headers.has(RECOMPOSE_REFS_HEADER)) {
      let ids: string[];
      try {
        ids = this.parseRecomposeRefs(new TextDecoder().decode(await readCapped(first, RECOMPOSE_REFS_MAX_BYTES)));
      } catch (e) {
        return text(502, `mosetta factory gate: bad recompose request (${msg(e)})`);
      }
      const known = this.learned.get(learnedKey) ?? new Set<string>();
      for (const id of ids) known.add(id);
      this.learned.set(learnedKey, known);
      if (this.learned.size > ARTIFACT_LRU) this.learned.delete(this.learned.keys().next().value!);
      const grown = await this.learnedModules(learnedKey, resolver, epoch, catalogAt);
      timing.add('recompose', 0, `learned=${grown?.ids.length ?? 0}`);
      const second = await this.runLine(iso, replay({ ...flags, recomposed: true }), resolver, selector, epoch, registry, grants, grown?.modules ?? null, timing, grown?.key ?? null);
      if (second.headers.has(RECOMPOSE_REFS_HEADER) || second.headers.has(RECOMPOSE_HEADER)) {
        return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
      }
      return second;
    }
    if (!first.headers.has(RECOMPOSE_HEADER)) return first;
    // the tar recomposition is a server action's (a build action hands its modules back); a site
    // has no business sending code — it asks by reference
    if (!iso.cacheId.startsWith('sa:')) {
      await first.body?.cancel();
      return text(502, 'mosetta factory gate: a recomposition with code comes from a server action only');
    }
    // the reported modules are UNTRUSTED — validate names/size, same profile
    let extra: Record<string, TWorkerModule>;
    try {
      extra = this.parseRecompose(await readCapped(first, RECOMPOSE_MAX_BYTES));
    } catch (e) {
      return text(502, `mosetta factory gate: bad recompose payload (${msg(e)})`);
    }
    const second = await this.runLine(iso, replay({ ...flags, recomposed: true }), resolver, selector, epoch, registry, grants, extra, timing);
    if (second.headers.has(RECOMPOSE_HEADER)) {
      return text(502, 'mosetta factory gate: recompose hop limit (1) exceeded');
    }
    return second;
  }

  /** a recomposition by reference: `{ ids }` — catalog entity ids, bounded, nothing else */
  parseRecomposeRefs(body: string): string[] {
    if (body.length > 64 * 1024) throw new Error('request too large');
    const parsed = JSON.parse(body) as { ids?: unknown };
    if (!Array.isArray(parsed.ids) || parsed.ids.length === 0) throw new Error('no ids');
    if (parsed.ids.length > RECOMPOSE_REFS_MAX) throw new Error(`more than ${RECOMPOSE_REFS_MAX} ids`);
    for (const id of parsed.ids) {
      if (typeof id !== 'string' || !ENTITY_ID_RE.test(id)) throw new Error(`bad id ${String(id)}`);
    }
    return parsed.ids as string[];
  }

  /**
   * The modules a site learned, fetched from the PUBLIC code store at the formula's address — a
   * site can only ever ask for code the project's catalog already serves; an id with no artifact
   * is forgotten. Named by the set of ids, not by their bytes (the epoch pins the bytes).
   */
  async learnedModules(key: string, resolver: StoreResolver, epoch: string, catalogAt: string): Promise<{ modules: Record<string, TWorkerModule>; key: string; ids: string[] } | null> {
    const known = this.learned.get(key);
    if (!known || known.size === 0) return null;
    const ids = [...known].sort();
    const catalog = this.knowledge.keptCatalog(catalogAt);
    const codes = await Promise.all(ids.map(async (id) => {
      const { integrity, provider } = catalog[id] ?? {};
      const located = resolver.locate({ store: 'provider-public', path: artifactPath(id), ...(integrity ? { integrity } : {}), ...(provider ? { provider } : {}) });
      return located ? this.artifact(located, epoch) : null;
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

  // the recompose payload is the same tar container, just in the opposite direction: manifest + modules
  parseRecompose(bytes: Uint8Array): Record<string, TWorkerModule> {
    if (bytes.length > RECOMPOSE_MAX_BYTES) throw new Error(`payload ${bytes.length} bytes > ${RECOMPOSE_MAX_BYTES}`);
    const entries = new Map(parseTar(bytes).map((e: { name: string; data: Uint8Array }) => [e.name, e.data]));
    const rawManifest = entries.get(RECOMPOSE_MANIFEST_ENTRY);
    if (!rawManifest) throw new Error(`no ${RECOMPOSE_MANIFEST_ENTRY}`);
    const manifest = JSON.parse(new TextDecoder().decode(rawManifest)) as {
      modules?: { entry?: unknown; name?: unknown; type?: unknown }[];
    };
    const extra: Record<string, TWorkerModule> = {};
    for (const m of manifest.modules ?? []) {
      if (typeof m.name !== 'string' || !SAFE_NAME_RE.test(m.name)) throw new Error(`bad module name ${String(m.name)}`);
      if (m.name === 'index.js' || m.name === ISOLATE_ENTRY_MODULE) throw new Error(`reserved name ${m.name}`);
      if (typeof m.entry !== 'string') throw new Error(`bad entry for ${m.name}`);
      const data = entries.get(m.entry);
      if (!data) throw new Error(`entry ${m.entry} not in payload`);
      if (m.type === 'wasm') {
        extra[m.name] = { wasm: data.slice().buffer };
      } else if (m.type === 'esModule') {
        extra[m.name] = new TextDecoder().decode(data);
      } else {
        throw new Error(`bad module type ${String(m.type)} for ${m.name}`);
      }
    }
    return extra;
  }

  async runLine(
    iso: ILineInstruction,
    request: Request,
    resolver: StoreResolver,
    selector: string,
    epoch: string,
    registry: readonly IStoreConnector[],
    grants: IGrants,
    extraModules: Record<string, TWorkerModule> | null = null,
    timing: ServerTiming | null = null,
    // a name for the extra modules when they are KNOWN by their ids (what a site learned): the
    // isolate is named by it instead of a hash of the bytes
    extraKey: string | null = null,
  ): Promise<Response> {
    if (Object.prototype.hasOwnProperty.call(iso.modules, 'index.js') || Object.prototype.hasOwnProperty.call(iso.sources ?? {}, 'index.js')) {
      return text(502, 'mosetta factory gate: "index.js" is reserved for the glue');
    }
    // modules reported by recomposition override neither the glue nor the instruction's explicit
    // names; composition identity includes their hash — same config → warm isolate
    let suffix = '';
    if (extraModules && extraKey !== null) {
      suffix = `+rl:${extraKey}`;
    } else if (extraModules) {
      const te = new TextEncoder();
      const parts: Uint8Array[] = [];
      for (const [name, mod] of Object.entries(extraModules).sort(([a], [b]) => a.localeCompare(b))) {
        parts.push(te.encode(`${name}\0`), typeof mod === 'string' ? te.encode(mod) : new Uint8Array(mod.wasm));
      }
      const total = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
      let offset = 0;
      for (const x of parts) {
        total.set(x, offset);
        offset += x.length;
      }
      const digest = await crypto.subtle.digest('SHA-256', total.slice().buffer);
      suffix = `+rc:${toBase64(new Uint8Array(digest)).slice(0, 16)}`;
    }
    // named by the code (epoch), the instruction and what it learned — not by the content: a
    // publish reaches a site as the generation its requests carry, the isolate lives on
    // Module globals must not retain one person's data or capabilities for another person.
    const word = request.headers.get(IDENTITY_HEADER);
    const authority = word ? `+who:${toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(word)))).slice(0, 22)}` : '';
    const sourceIdentity = iso.cacheId.startsWith('sa:') ? '+src:' + await instructionSourceIdentity(iso, resolver) : '';
    const name = `iso:${this.scope}|${selector}:${epoch}:${iso.cacheId}${sourceIdentity}${suffix}${grants.actionsKey !== null ? `+g:${grants.actionsKey}` : ''}${authority}${grants.viewKey ? '+view:' + grants.viewKey : ''}+rt:${await this.runtimeIdentity()}`;
    const withExtra = (modules: Record<string, TWorkerModule>) => {
      for (const [extra, mod] of Object.entries(extraModules ?? {})) {
        if (modules[extra] === undefined) modules[extra] = mod;
      }
      return modules;
    };
    let ready: Record<string, TWorkerModule> | null = null;
    if (!this.composed.has(name)) {
      // a first composition: its failures are answered as such (a missing artifact, a mismatch).
      // One under way in another request: wait for it to land, within a bound
      const compose = async (): Promise<Record<string, TWorkerModule> | Response | null> => {
        const since = this.composing.get(name);
        if (since !== undefined) {
          while (this.composing.get(name) === since && Date.now() - since < COMPOSE_WAIT_MS) await new Promise((r) => setTimeout(r, 25));
          if (this.composed.has(name)) return null; // landed: the loader holds the isolate
        }
        const mine = Date.now();
        this.composing.set(name, mine);
        try {
          const result = await this.compose(iso, resolver, epoch);
          // known as composed BEFORE the mark goes: a waiter that wakes finds it landed
          if (!(result instanceof Response)) {
            this.materialized.set(name, this.compositionAssets.get(result) ?? []);
            this.composed.add(name);
            if (this.composed.size > ARTIFACT_LRU) {
              const first = this.composed.values().next().value!; this.composed.delete(first); this.materialized.delete(first);
            }
          }
          return result;
        } finally {
          if (this.composing.get(name) === mine) this.composing.delete(name);
        }
      };
      const composed = await (timing ? timing.measure('compose', compose) : compose());
      if (composed instanceof Response) return composed;
      if (composed) ready = withExtra(composed);
    }
    const assets = this.materialized.get(name) ?? [];
    const assetIdentity = await sriOf(JSON.stringify(assets));
    // a warm isolate's code is not fetched again: the loader holds it. Should it have dropped it,
    // it asks this factory, which composes as above — a failure then surfaces as the isolate's
    const modules = async (): Promise<Record<string, TWorkerModule>> => {
      if (ready) return ready;
      const composed = await this.compose(iso, resolver, epoch);
      if (composed instanceof Response) throw new Error(`composition failed (${composed.status})`);
      if (JSON.stringify(this.compositionAssets.get(composed) ?? []) !== JSON.stringify(assets)) {
        this.composed.delete(name); this.materialized.delete(name);
        throw new Error('Materialized source assets changed during code reload');
      }
      return withExtra(composed);
    };
    const site = isSiteIsolate(iso);
    const workerCode = async (): Promise<IWorkerCode> => {
      const composedModules = await modules();
      return {
        compatibilityDate: COMPAT_DATE,
        compatibilityFlags: COMPAT_FLAGS,
        mainModule: 'index.js',
        modules: composedModules,
        // a server action's (a handler's) own way out, where the host gives one: its own site comes
        // back in through the host — an MCP handler calls the site's actions by `fetch`, which a
        // zone's subrequest to itself would otherwise skip
        ...(iso.cacheId.startsWith('sa:') && grants.outbound ? { globalOutbound: grants.outbound } : {}),
        env: {
          // Cached code carries static data only. RPC capabilities belong to each invocation.
          ...(iso.data ?? {}),
          // a site knows its own map (what a page lacks is asked for by reference) and its engine
          // (a page of another root's facet is handed over)
          ...(site ? {
            [COMPOSED_ENV]: Object.keys(composedModules)
              .filter((n) => n.endsWith('.js') && n !== 'index.js' && n !== ISOLATE_ENTRY_MODULE && !Object.prototype.hasOwnProperty.call(iso.sources ?? {}, n))
              .map((n) => n.slice(0, -'.js'.length)),
            [SITE_ENGINE_ENV]: engineOf(iso.cacheId),
          } : {}),
        },
      };
    };
    const loader = this.loader!;
    const loadOnce = isLiveSite(iso) && REQUEST_LOCAL_CABINET_RENDERERS.has(engineOf(iso.cacheId));
    const workerName = name + '+assets:' + assetIdentity;
    const isolate = loadOnce && loader.load ? loader.load(await workerCode())
      : loader.get(loadOnce ? workerName + '+request:' + crypto.randomUUID() : workerName, workerCode);
    try {
      // the ORIGINAL request — with its body — goes to the target; the response streams through
      const view: TStoreView = iso.cacheId.startsWith('sa:') ? 'action' : isLiveSite(iso) ? 'public' : 'preview';
      const bindings = {
        ...grantedEnv(iso, registry, (grant) => grants.store(grant, request, view, assets), grants.actions),
        ...secretsEnv(iso, grants.secrets),
        ...databaseEnv(iso, grants.database),
        [CALLER_OUTBOUND_BINDING]: view === 'action' ? grants.callerOutbound : null,
        [PERSONAL_MEMORY_BINDING]: view === 'action' ? grants.personal ?? null : null,
        [PLATFORM_BINDING]: view === 'action' ? grants.platform ?? null : null,
        [CODE_IO_BINDING]: view === 'action' ? grants.code ?? null : null,
      };
      const run = () => isolate.getEntrypoint(undefined, { props: { bindings } }).fetch(request);
      return await (timing ? timing.measure('render', run) : run());
    } catch (e) {
      // e.g. the isolate failed to START (broken artifact) — "can't serve", never a runner crash
      return text(502, `mosetta factory gate: line ${iso.cacheId} failed (${msg(e)})`);
    }
  }

  /**
   * The instruction's modules with the glue, fetched AT ONCE — every module's code and its descriptor
   * in parallel (an SSR closure names dozens): the delivery integrity check, then the set's assets.
   * A failure is the answer for the request — the first one in the instruction's order.
   */
  async compose(iso: ILineInstruction, resolver: StoreResolver, epoch: string): Promise<Record<string, TWorkerModule> | Response> {
    const fetched = await Promise.all(Object.entries(iso.modules).map(async ([name, ref]) => {
      const located = resolver.locate(ref);
      if (!located) return { name, ref, located: false as const, code: null, described: null, integrityMismatch: false };
      let integrityMismatch = false;
      const checkedArtifact = this.artifactOrThrow(located, epoch).catch((error: unknown) => {
        if (error instanceof ArtifactIntegrityMismatch) integrityMismatch = true;
        else console.warn(`[mosetta factory gate] ${located.url} unreadable: ${msg(error)}`);
        return null;
      });
      const [code, described] = await Promise.all([checkedArtifact, this.describe(ref, resolver, epoch)]);
      return { name, ref, located: true as const, code, described, integrityMismatch };
    }));
    // the runner's own modules first (the catalog): a fetched one of the same name wins
    const assets: IMaterializedStoreAsset[] = [];
    const modules: Record<string, TWorkerModule> = { ...(iso.sources ?? {}), 'index.js': UNIVERSAL_GLUE_SOURCE };
    const site = isSiteIsolate(iso);
    for (const { name, ref, located, code, described, integrityMismatch } of fetched) {
      if (!located) return text(502, `mosetta factory gate: unresolvable store ref for "${name}"`);
      if (code === null && site && name !== ISOLATE_ENTRY_MODULE) {
        // a block of the site's set that cannot be had (gone from the store, not what the catalog
        // names): the set goes on without it — the pages that use it degrade, the site stands
        console.warn(`[mosetta factory gate] ${iso.cacheId}: ${ref.path} left out of the set (missing or not what its tile descriptor names)`);
        continue;
      }
      if (integrityMismatch) return errorJson(502, { code: 'INTEGRITY_MISMATCH', name, id: described?.id ?? ref.path });
      if (code === null) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name, store: ref.store, path: ref.path });
      modules[name] = code;
      const actualSource = resolver.locate(ref);
      const integrity = actualSource?.integrity ?? described?.integrity;
      const verifiedSource = actualSource?.asset && integrity && (await sriOf(code)) === integrity;
      if (verifiedSource) assets.push(Object.freeze({ ...actualSource.asset, integrity: integrity }));
      // private catalog: the descriptor next to the monolith — delivery integrity check
      // plus the set's assets (wasm as declared modules)
      if (described) {
        if (described.integrity && (await sriOf(code)) !== described.integrity) {
          return errorJson(502, { code: 'INTEGRITY_MISMATCH', name, id: described.id });
        }
        const missing = await this.composeAssets(modules, described, resolver, epoch, ref.provider, verifiedSource ? assets : []);
        if (missing) return errorJson(404, { code: 'ARTIFACT_NOT_FOUND', name: missing, store: ref.store });
      }
    }
    this.compositionAssets.set(modules, Object.freeze(assets));
    return modules;
  }

  // Descriptor for a formula-shaped ref modules/<id>/<id>.js (co-located json). A missing
  // descriptor is not an error: a provider without a catalog composes as before, unchecked.
  async describe(ref: IArtifactRef, resolver: StoreResolver, epoch: string): Promise<IPrivateDescriptor | null> {
    if (ref.store !== 'provider-private') return null;
    try {
      const m = MODULE_PATH_RE.exec(ref.path);
      if (m) {
        const located = resolver.locate({ store: 'provider-private', path: `modules/${m[1]}/${m[1]}.json`, ...(ref.provider ? { provider: ref.provider } : {}) });
        const raw = located ? await this.artifact(located, epoch) : null;
        return raw === null ? null : asDescriptor(JSON.parse(raw));
      }
    } catch { /* catalog broken/unreadable — compose without it, like a provider with no catalog */ }
    return null;
  }

  // Descriptor assets → set modules. The only executable form is { wasm } (compiling wasm at
  // runtime is forbidden); source maps and other assets do not travel into the isolate's set.
  // Returns the name of an unreachable asset, or null.
  async composeAssets(
    modules: Record<string, TWorkerModule>,
    described: IPrivateDescriptor,
    resolver: StoreResolver,
    epoch: string,
    // the code source the module was read from: its assets are beside it
    provider?: string,
    assets: IMaterializedStoreAsset[] = [],
  ): Promise<string | null> {
    for (const asset of described.assets ?? []) {
      if (!asset.endsWith('.wasm')) continue;
      if (modules[asset] !== undefined) continue; // an explicit instruction name wins
      const located = resolver.locate({ store: 'provider-private', path: `modules/${described.id}/${asset}`, ...(provider ? { provider } : {}) });
      const bytes = located ? await this.artifactBytes(located, epoch) : null;
      if (!bytes) return `${described.id}/${asset}`;
      modules[asset] = { wasm: bytes };
      if (located?.asset) {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        assets.push(Object.freeze({ ...located.asset, integrity: 'sha256-' + toBase64(digest) }));
      }
    }
    return null;
  }

  // binary artifacts (wasm engines — megabytes): a tiny dedicated cache so neighboring
  // compositions of the same epoch do not re-download them
  async artifactBytes(located: ILocated, epoch: string): Promise<ArrayBuffer | null> {
    const key = `${epoch}|${located.url}|${located.integrity ?? ''}`;
    const hit = this.binaries.get(key);
    if (hit !== undefined) return hit;
    const res = await located.read();
    if (!res.ok) return null;
    const bytes = await res.arrayBuffer();
    this.binaries.set(key, bytes);
    if (this.binaries.size > 8) this.binaries.delete(this.binaries.keys().next().value!);
    return bytes;
  }

  /**
   * An artifact's text — from this runner's memory, the edge, or the store. With an integrity, the
   * bytes from the store are checked BEFORE anything is kept: what does not hash to it is not the
   * artifact (null), whatever cached copy answered. A store that fails is null too, never a throw.
   */
  async artifact(located: ILocated, epoch: string): Promise<string | null> {
    try {
      return await this.artifactOrThrow(located, epoch);
    } catch (e) {
      console.warn(`[mosetta factory gate] ${located.url} unreadable: ${msg(e)}`);
      return null;
    }
  }

  async artifactOrThrow(located: ILocated, epoch: string): Promise<string | null> {
    const key = `${epoch}|${located.url}|${located.integrity ?? ''}`;
    const hit = this.artifacts.get(key);
    if (hit !== undefined) {
      // refresh LRU position
      this.artifacts.delete(key);
      this.artifacts.set(key, hit);
      return hit;
    }
    // the edge cache next: an artifact is immutable within its epoch, and a cold instance of the
    // Worker finds there what a neighbour fetched
    const edgeKey = this.mosaicCache ? new Request(`https://artifacts.mosetta.invalid/?key=${encodeURIComponent(`${this.scope}|${key}`)}`) : null;
    const kept = edgeKey ? await this.mosaicCache!.match(edgeKey).catch(() => undefined) : undefined;
    let code: string;
    if (kept) {
      code = await kept.text();
    } else {
      const res = await located.read();
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      code = await res.text();
    }
    // Cached bytes are subject to the same current SRI requirement as origin bytes.
    if (located.integrity && (await sriOf(code)) !== located.integrity) {
      throw new ArtifactIntegrityMismatch('The artifact bytes do not match the pinned integrity');
    }
    // awaited: a put left running after the answer may be cut off with it
    if (!kept && edgeKey) await this.mosaicCache!.put(edgeKey, new Response(code, { headers: { 'cache-control': ARTIFACT_STORE_CONTROL } })).catch(() => undefined);
    this.artifacts.set(key, code);
    if (this.artifacts.size > ARTIFACT_LRU) this.artifacts.delete(this.artifacts.keys().next().value!);
    return code;
  }
}
