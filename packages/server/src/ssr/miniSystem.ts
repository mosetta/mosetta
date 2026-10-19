// The server-side System (SSR epic stage 3). The PROTOCOL contract is the artifact FORMAT —
// named `System.register('<full-id>', [deps], declare)` — not the systemjs library: in the
// browser the real SystemJS executes it, in an isolate THIS ~100-line registry does (the real
// one assumes documents, script loading and fetch+eval — all absent/forbidden here). Code enters
// the isolate only through Worker Loader composition; imported siblings self-register against
// the global `System` this class is installed as.
//
// Resolution mirrors the client EXACTLY by reusing @mosetta/runtime's resolver (version policy:
// singleton/pin remap, co-location by parentUrl) — server and client can never disagree on which
// version links. The registry is keyed by the same formula URLs the client would load, which also
// gives modules their real provider URL as `import.meta.url` (workerd supplies none — pinned by
// isolateSiblings) — so `__asset(rel, meta.url)` produces correct absolute URLs in server HTML.
import { createResolver } from '@mosetta/runtime/resolver';
import type { IRuntimeResolver } from '@mosetta/runtime/resolver';
import { parseDependencyFullId } from '@mosetta/runtime/naming';

type TNamespace = Record<string, unknown>;
type TExportFn = (nameOrObj: string | TNamespace, value?: unknown) => unknown;

interface IDeclareContext {
  meta: { url: string };
  import(id: string): Promise<TNamespace>;
}

interface IRegistration {
  setters?: Array<((ns: TNamespace) => void) | undefined>;
  execute?: () => unknown;
}

type TDeclare = (exportFn: TExportFn, context: IDeclareContext) => IRegistration;

// substitution keys are NORMALIZED specifiers (naming canon): every composed VERSION of a
// substituted package links against the runtime-provided namespace — the singleton-by-runtime
const SUB_PREFIX = 'mosetta-sub:';

export class MiniSystem {
  private readonly resolver: IRuntimeResolver;

  private readonly defines = new Map<string, { deps: string[]; declare: TDeclare }>();

  private readonly namespaces = new Map<string, TNamespace>();

  constructor(
    private readonly base: string,
    versionsConfig: unknown,
    private readonly substitutions: Map<string, TNamespace>,
    // the base of the code source an entity lives with, when not the host's (ADR-0070): its key —
    // the client's url — is that source's, as the browser reads it
    private readonly baseOf: (id: string) => string | undefined = () => undefined,
  ) {
    this.resolver = createResolver({ base, config: versionsConfig, warn: () => {}, baseOf });
    for (const [spec, ns] of substitutions) this.namespaces.set(`${SUB_PREFIX}${spec}`, ns);
  }

  // called by imported siblings (named registers); first registration per key wins (dedup —
  // two versions collapsed by policy both register onto the same canonical URL)
  register(name: unknown, deps: unknown, declare: unknown): void {
    if (typeof name !== 'string' || !Array.isArray(deps) || typeof declare !== 'function') {
      throw new Error('mini-System accepts NAMED registers only: System.register(name, deps, declare)');
    }
    const key = this.keyOf(name);
    if (!this.defines.has(key)) this.defines.set(key, { deps: deps as string[], declare: declare as TDeclare });
  }

  import(id: string, parentUrl?: string): Promise<TNamespace> {
    return Promise.resolve(this.instantiate(this.keyOf(id, parentUrl)));
  }

  // id → registry key: substitution short-circuit → dependency formula (policy applied — the
  // client's exact resolution) → module formula. Keys ARE the client's URLs.
  private keyOf(id: string, parentUrl?: string): string {
    const parsed = parseDependencyFullId(id);
    if (parsed && this.substitutions.has(parsed.normSpecifier)) return `${SUB_PREFIX}${parsed.normSpecifier}`;
    const dep = this.resolver.resolveUrl(id, parentUrl);
    if (dep) return dep;
    if (id.startsWith('_ns_')) return `${this.baseOf(id) ?? this.base}modules/${id}/${id}.js`;
    return id;
  }

  // synchronous link+execute (all code is already composed & registered — nothing to fetch).
  // Cycle tolerance: the namespace is registered BEFORE deps link, so a cycle sees the (still
  // filling) namespace object; setters are fired once, not live-rebound — enough for the real
  // graphs here (framework libs are facades, react is substituted). Full live bindings can come
  // later without changing the artifact format.
  private instantiate(key: string): TNamespace {
    const existing = this.namespaces.get(key);
    if (existing) return existing;
    const define = this.defines.get(key);
    if (!define) throw new Error(`module is not composed into this isolate: ${key}`);
    const ns: TNamespace = {};
    this.namespaces.set(key, ns);
    const exportFn: TExportFn = (nameOrObj, value) => {
      if (typeof nameOrObj === 'string') ns[nameOrObj] = value;
      else Object.assign(ns, nameOrObj);
      return value;
    };
    const registration = define.declare(exportFn, {
      meta: { url: key },
      import: (dep: string) => Promise.resolve(this.instantiate(this.keyOf(dep, key))),
    });
    define.deps.forEach((dep, i) => {
      const depNs = this.instantiate(this.keyOf(dep, key));
      registration.setters?.[i]?.(depNs);
    });
    registration.execute?.();
    return ns;
  }
}
