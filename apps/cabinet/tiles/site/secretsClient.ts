import { CabinetError } from '../projects/cabinetErrors';

export interface ISiteSecret {
  readonly scope: string;
  readonly name: string;
  readonly secret: boolean;
  readonly value?: string;
  readonly updatedAt: string;
  readonly updatedBy: string | null;
}

export type TSecretsList
  = | { state: 'loading' }
    | { state: 'failed'; message: string }
    | { state: 'ready'; secrets: readonly ISiteSecret[] };

export interface ISaveSecretInput {
  readonly scope: string;
  readonly name: string;
  readonly value: string;
  readonly secret: boolean;
}

const NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const MODULE_RE = /^[a-z][A-Za-z0-9]{0,63}$/;

/** Formatting and validation rules for site secrets and scopes. */
export class SecretsPolicy {
  static scopeWords(scope: string, own: string): string {
    if (scope === '/') return 'every tile palette';
    if (scope === `/${own}`) return 'this site\'s code';
    const [, namespace, module] = scope.split('/');
    return module ? `${namespace} · ${module}` : namespace;
  }

  static formatDay(iso: string): string {
    return new Date(iso).toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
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
}

/** HTTP client for reading and mutating a site's secrets through the host secrets endpoint. */
export class SiteSecretsClient {
  private readonly url: string;

  constructor(
    subdomain: string,
    private readonly fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {
    this.url = `/__mosetta__/sites/${encodeURIComponent(subdomain)}/secrets`;
  }

  async list(): Promise<readonly ISiteSecret[]> {
    return SiteSecretsClient.parseResponse(await this.fetchImpl(this.url));
  }

  async save(input: ISaveSecretInput): Promise<readonly ISiteSecret[]> {
    return this.mutate('PUT', input);
  }

  async remove(scope: string, name: string): Promise<readonly ISiteSecret[]> {
    return this.mutate('DELETE', { scope, name });
  }

  private async mutate(method: 'PUT' | 'DELETE', body: object): Promise<readonly ISiteSecret[]> {
    const res = await this.fetchImpl(this.url, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return SiteSecretsClient.parseResponse(res);
  }

  private static async parseResponse(res: Response): Promise<readonly ISiteSecret[]> {
    const body = (await res.json()) as { secrets?: ISiteSecret[]; error?: { code: string; message?: string } };
    if (!res.ok || !body.secrets) {
      throw new CabinetError(body.error?.message ?? `the platform answered ${res.status}`, { status: res.status });
    }
    return body.secrets;
  }
}
