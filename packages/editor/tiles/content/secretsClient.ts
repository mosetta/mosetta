// Portable client and validation policy for managing a project's secrets from Workbench.
import { AppError, Errors } from '@mosetta/core';

export const WORKBENCH_SECRETS_PATH = '/__mosetta__/secrets';

export interface IProjectSecret {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
  readonly value?: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

export interface ISaveSecretInput {
  readonly scope: string;
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
}

export interface IScopeSecretGroup {
  readonly key: string;
  readonly label: string;
  readonly scopePath: string;
  readonly items: readonly IProjectSecret[];
}

export interface ICatalogTileLike {
  readonly reference: {
    readonly namespace: string;
    readonly name: string;
  };
  readonly internal?: boolean;
}

export type TSecretsState
  = | { readonly state: 'loading' }
    | { readonly state: 'forbidden'; readonly message: string }
    | { readonly state: 'unavailable'; readonly message: string }
    | { readonly state: 'failed'; readonly message: string }
    | { readonly state: 'ready'; readonly secrets: readonly IProjectSecret[] };

export class SecretsRequestError extends AppError {
  readonly status: number;

  readonly reason: string;

  constructor(message: string, options: { readonly status: number; readonly reason: string; readonly parentError?: Error }) {
    super({ appErrorType: 'SECRETS_REQUEST_ERROR', message, parentError: options.parentError });
    this.status = options.status;
    this.reason = options.reason;
  }
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODULE_RE = /^[a-z][A-Za-z0-9_-]{0,63}$/;

/** Formatting, grouping, filtering, validation, and permission discovery helpers for Workbench secrets. */
export class SecretsPolicy {
  static parseScope(scope: string, fallbackNamespace: string): { readonly namespace: string; readonly moduleName: string } {
    if (scope === '/') return { namespace: '/', moduleName: '' };
    const parts = scope.split('/').filter(Boolean);
    if (parts[0]?.startsWith('@') && parts.length >= 2) {
      return { namespace: `${parts[0]}/${parts[1]}`, moduleName: parts[2] ?? '' };
    }
    return { namespace: parts[0] || fallbackNamespace, moduleName: parts[1] ?? '' };
  }

  static scopeWords(scope: string, _own?: string): string {
    if (scope === '/') return 'All palettes';
    const { namespace, moduleName } = SecretsPolicy.parseScope(scope, '');
    if (namespace === '@host') return 'Platform host (@host)';
    return moduleName ? `${namespace}\u00A0· ${moduleName}` : (namespace || scope);
  }

  static scopeHint(namespace: string, moduleName = ''): string {
    if (namespace === '/') return 'Readable by all tile palettes connected to this site.';
    if (namespace === '@host') return 'Readable only by the Mosetta platform host runtime.';
    const trimmed = moduleName.trim();
    return trimmed
      ? `Readable only by the ${trimmed} tile in ${namespace}.`
      : `Readable by all server tiles in ${namespace}.`;
  }

  static defaultNamespace(own: string, namespaces: readonly string[]): string {
    if (own && namespaces.includes(own)) return own;
    if (own && !own.startsWith('@')) {
      const scoped = namespaces.find((ns) => ns === `@mosetta/${own}` || ns.endsWith(`/${own}`));
      if (scoped) return scoped;
    }
    return namespaces[0] ?? '/';
  }

  static scopeGroupKey(scope: string): string {
    if (scope === '/') return '/';
    const { namespace } = SecretsPolicy.parseScope(scope, '');
    return namespace ? `/${namespace}` : '/';
  }

  static scopeTileLabel(scope: string): string {
    const { moduleName } = SecretsPolicy.parseScope(scope, '');
    return moduleName || 'All tiles';
  }

  static formatDay(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return date.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
  }

  static buildScope(namespace: string, moduleName: string): string {
    if (namespace === '/') return '/';
    const trimmed = moduleName.trim();
    return `/${namespace}${trimmed ? `/${trimmed}` : ''}`;
  }

  static validateName(name: string): string | null {
    return name && !NAME_RE.test(name)
      ? 'Capital letters, digits and _ — starting with a letter: D1_TOKEN'
      : null;
  }

  static validateModule(moduleName: string): string | null {
    const trimmed = moduleName.trim();
    return trimmed && !MODULE_RE.test(trimmed)
      ? 'A tile is named as its folder: booking'
      : null;
  }

  /**
   * UI discovery check from `/__mosetta__/project` allowances: returns `false` when the host
   * explicitly declared the caller's allowances and none grants `secrets.manage`, `true` when
   * granted, and `null` when allowances were not declared so the server decides.
   */
  static canManage(may: readonly { readonly permission: string; readonly scopeId: string }[] | null | undefined): boolean | null {
    if (!may) return null;
    return may.some((entry) => (entry.permission === '*' || entry.permission === 'secrets.manage') && entry.scopeId === '*');
  }

  static collectNamespaces(own: string, catalog: readonly string[], secrets: readonly IProjectSecret[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (ns: string): void => {
      if (!ns || ns === '/' || ns === '@host' || seen.has(ns)) return;
      seen.add(ns);
      out.push(ns);
    };
    const hasScopedOwn = Boolean(own && !own.startsWith('@') && catalog.some((ns) => ns === `@mosetta/${own}` || ns.endsWith(`/${own}`)));
    if (own && !hasScopedOwn) add(own);
    for (const ns of catalog) add(ns);
    for (const secret of secrets) {
      const { namespace } = SecretsPolicy.parseScope(secret.scope, '');
      add(namespace);
    }
    return out;
  }

  static collectTilesByNamespace(entries: readonly ICatalogTileLike[]): Record<string, readonly string[]> {
    const map = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (entry.internal) continue;
      const ns = entry.reference.namespace;
      const name = entry.reference.name;
      if (!ns || !name) continue;
      let set = map.get(ns);
      if (!set) {
        set = new Set<string>();
        map.set(ns, set);
      }
      set.add(name);
    }
    const result: Record<string, readonly string[]> = {};
    for (const [ns, set] of map.entries()) {
      result[ns] = [...set].sort((a, b) => a.localeCompare(b));
    }
    return result;
  }

  static groupByScope(secrets: readonly IProjectSecret[], own: string): readonly IScopeSecretGroup[] {
    const buckets = new Map<string, IProjectSecret[]>();
    for (const item of secrets) {
      const key = SecretsPolicy.scopeGroupKey(item.scope);
      const list = buckets.get(key) ?? [];
      list.push(item);
      buckets.set(key, list);
    }
    const ownKey = own ? `/${own}` : '';
    const sortedKeys = [...buckets.keys()].sort((a, b) => {
      if (a === ownKey) return -1;
      if (b === ownKey) return 1;
      if (a === '/') return 1;
      if (b === '/') return -1;
      return a.localeCompare(b);
    });
    return sortedKeys.map((key) => {
      const items = (buckets.get(key) ?? []).slice().sort((a, b) => (
        a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope)
      ));
      return {
        key,
        scopePath: key,
        label: SecretsPolicy.scopeWords(key, own),
        items,
      };
    });
  }

  static filterSecrets(secrets: readonly IProjectSecret[], query: string, own: string): readonly IProjectSecret[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return secrets;
    return secrets.filter((entry) => {
      const haystack = [
        entry.name,
        entry.scope,
        SecretsPolicy.scopeWords(entry.scope, own),
        entry.secret ? 'sealed' : (entry.value ?? ''),
        entry.updatedBy ?? '',
      ].join(' ').toLowerCase();
      return haystack.includes(needle);
    }).sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope));
  }
}

/** HTTP client for reading and mutating a project's secrets through `/__mosetta__/secrets`. */
export class WorkbenchSecretsClient {
  constructor(
    private readonly url: string = WORKBENCH_SECRETS_PATH,
    private readonly fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {}

  async list(): Promise<readonly IProjectSecret[]> {
    return WorkbenchSecretsClient.parseResponse(await this.fetchImpl(this.url, { headers: { accept: 'application/json' } }));
  }

  async save(input: ISaveSecretInput): Promise<readonly IProjectSecret[]> {
    return this.mutate('PUT', input);
  }

  async remove(scope: string, name: string): Promise<readonly IProjectSecret[]> {
    return this.mutate('DELETE', { scope, name });
  }

  static classifyError(caught: unknown): Exclude<TSecretsState, { state: 'loading' } | { state: 'ready' }> {
    if (AppError.isAppError<SecretsRequestError>(caught, 'SECRETS_REQUEST_ERROR')) {
      if (caught.status === 403 || caught.reason === 'OWNER_ONLY' || caught.reason === 'FORBIDDEN') {
        return { state: 'forbidden', message: caught.message };
      }
      if (caught.status === 501 || caught.reason === 'NO_SECRETS') {
        return { state: 'unavailable', message: caught.message };
      }
      return { state: 'failed', message: caught.message };
    }
    return { state: 'failed', message: Errors.toError(caught).message };
  }

  private async mutate(method: 'PUT' | 'DELETE', body: object): Promise<readonly IProjectSecret[]> {
    const res = await this.fetchImpl(this.url, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    return WorkbenchSecretsClient.parseResponse(res);
  }

  private static async parseResponse(res: Response): Promise<readonly IProjectSecret[]> {
    let body: { secrets?: IProjectSecret[]; error?: { code?: string; message?: string } } | null = null;
    try {
      body = (await res.json()) as { secrets?: IProjectSecret[]; error?: { code?: string; message?: string } };
    } catch {
      // fallback: non-JSON response body surfaces HTTP status without leaking raw text
      body = null;
    }
    if (!res.ok || !body?.secrets) {
      throw new SecretsRequestError(
        body?.error?.message ?? `The host answered with HTTP ${res.status}.`,
        { status: res.status, reason: body?.error?.code ?? `HTTP_${res.status}` },
      );
    }
    return body.secrets;
  }
}
