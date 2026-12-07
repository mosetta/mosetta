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
const MODULE_RE = /^[a-z][A-Za-z0-9]{0,63}$/;

/** Formatting, validation, and permission discovery helpers for Workbench secrets. */
export class SecretsPolicy {
  static scopeWords(scope: string, own: string): string {
    if (scope === '/') return 'every tile palette';
    if (scope === `/${own}`) return 'this site\'s code';
    const [, namespace, module] = scope.split('/');
    return module ? `${namespace} · ${module}` : (namespace || scope);
  }

  static parseScope(scope: string, fallbackNamespace: string): { readonly namespace: string; readonly moduleName: string } {
    if (scope === '/') return { namespace: '/', moduleName: '' };
    const [, namespace, moduleName = ''] = scope.split('/');
    return { namespace: namespace || fallbackNamespace, moduleName };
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
      if (!ns || ns === '/' || seen.has(ns)) return;
      seen.add(ns);
      out.push(ns);
    };
    add(own);
    for (const ns of catalog) add(ns);
    for (const secret of secrets) {
      const { namespace } = SecretsPolicy.parseScope(secret.scope, '');
      add(namespace);
    }
    return out;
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
