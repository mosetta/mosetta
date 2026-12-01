import { CabinetError } from '../projects/cabinetErrors';

export type TProjectDomainStatus = 'pending' | 'verified';

export interface IProjectDomainItem {
  readonly id: string;
  readonly domain: string;
  readonly status: TProjectDomainStatus;
  readonly verificationToken: string;
  readonly verifiedAt: string | null;
  readonly createdAt: string;
}

export interface IProjectDomainsSnapshot {
  readonly domains: readonly IProjectDomainItem[];
  readonly cnameTarget: string;
  readonly owner: boolean;
}

export interface IVerifyDomainResult extends IProjectDomainsSnapshot {
  readonly verified: boolean;
  readonly reason?: string;
  readonly record: IProjectDomainItem;
}

export type TDomainsLoadState
  = | { readonly state: 'loading' }
    | { readonly state: 'failed'; readonly message: string }
    | { readonly state: 'ready'; readonly data: IProjectDomainsSnapshot };

interface IDomainsApiBody {
  readonly domains?: IProjectDomainItem[];
  readonly cnameTarget?: string;
  readonly owner?: boolean;
  readonly verified?: boolean;
  readonly reason?: string;
  readonly record?: IProjectDomainItem;
  readonly error?: { readonly code?: string; readonly message?: string };
}

async function readJsonBody(res: Response): Promise<IDomainsApiBody | null> {
  try {
    return (await res.json()) as IDomainsApiBody;
  } catch {
    // fallback: non-JSON response body falls through to HTTP status text
    return null;
  }
}

function parseSnapshot(res: Response, body: IDomainsApiBody | null): IProjectDomainsSnapshot {
  if (!res.ok || !Array.isArray(body?.domains) || typeof body.cnameTarget !== 'string') {
    throw new CabinetError(body?.error?.message ?? `The platform answered HTTP ${res.status}`, { status: res.status });
  }
  return {
    domains: body.domains,
    cnameTarget: body.cnameTarget,
    owner: Boolean(body.owner),
  };
}

/** HTTP client for listing, adding, verifying, and removing custom domains on a site. */
export class SiteDomainsClient {
  private readonly url: string;

  constructor(
    subdomain: string,
    private readonly fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
  ) {
    this.url = `/__mosetta__/sites/${encodeURIComponent(subdomain)}/domains`;
  }

  async list(): Promise<IProjectDomainsSnapshot> {
    const res = await this.fetchImpl(this.url, { headers: { accept: 'application/json' } });
    return parseSnapshot(res, await readJsonBody(res));
  }

  async add(domain: string): Promise<IProjectDomainsSnapshot> {
    const res = await this.send('POST', { domain });
    return parseSnapshot(res, await readJsonBody(res));
  }

  async verify(id: string): Promise<IVerifyDomainResult> {
    const res = await this.send('PUT', { id });
    const body = await readJsonBody(res);
    const snapshot = parseSnapshot(res, body);
    if (typeof body?.verified !== 'boolean' || !body.record) {
      throw new CabinetError(body?.error?.message ?? `The platform answered HTTP ${res.status}`, { status: res.status });
    }
    return {
      ...snapshot,
      verified: body.verified,
      reason: body.reason,
      record: body.record,
    };
  }

  async remove(id: string): Promise<IProjectDomainsSnapshot> {
    const res = await this.send('DELETE', { id });
    return parseSnapshot(res, await readJsonBody(res));
  }

  private async send(method: 'POST' | 'PUT' | 'DELETE', body: object): Promise<Response> {
    return this.fetchImpl(this.url, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
  }
}
