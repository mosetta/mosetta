import { Errors } from '@mosetta/core';
import { ProjectDomainName } from '@mosetta/tenancy';
import type { IProjectDomainRecord, TAddProjectDomainResult } from '@mosetta/tenancy';

export const DOMAINS_PATH = '/__mosetta__/domains';
export const MANAGE_DOMAINS_PERMISSION = '@mosetta/editor.domains.manage';
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

export type TDnsVerifyResult
  = | { readonly verified: true }
    | { readonly verified: false; readonly reason: string };

interface IDomainRights {
  readonly owner: boolean;
  readonly canManage: boolean;
}

export interface IProjectDomainsHere {
  list(): Promise<readonly IProjectDomainRecord[]>;
  byId(id: string): Promise<IProjectDomainRecord | null>;
  add(rawDomain: string): Promise<TAddProjectDomainResult>;
  markVerified(id: string): Promise<IProjectDomainRecord | null>;
  remove(id: string): Promise<IProjectDomainRecord | null>;
  readonly cnameTarget: string;
  readonly siteOrigin?: string;
  readonly disallowedSuffixes?: readonly string[];
  readonly invalidate?: (domain: string) => void;
  readonly fetchImpl?: typeof fetch;
}

interface IDohAnswer {
  readonly type?: number;
  readonly data?: string;
}

interface IDohResponse {
  readonly Status?: number;
  readonly Answer?: readonly IDohAnswer[];
}

function unquoteTxt(data: string): string {
  return data.trim().replace(/^"+|"+$/g, '').replace(/"\s+"/g, '');
}

/** Portable DNS-over-HTTPS ownership verifier (`TXT _mosetta.<domain>`). */
export class DnsOwnershipVerifier {
  static async verify(options: {
    readonly domain: string;
    readonly verificationToken: string;
    readonly fetchImpl?: typeof fetch;
  }): Promise<TDnsVerifyResult> {
    const txtHost = ProjectDomainName.txtRecordHost(options.domain);
    const fetcher = options.fetchImpl ?? fetch;
    let response: Response;
    try {
      const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(txtHost)}&type=TXT`;
      response = await fetcher(url, { headers: { accept: 'application/dns-json' } });
    } catch (caught) {
      return { verified: false, reason: `DNS lookup failed: ${Errors.toError(caught).message}` };
    }
    if (!response.ok) {
      return { verified: false, reason: `DNS lookup returned HTTP ${response.status}` };
    }
    let body: IDohResponse;
    try {
      body = (await response.json()) as IDohResponse;
    } catch {
      // fallback: unparseable DoH JSON treated as verification failure
      return { verified: false, reason: 'DNS lookup returned an unreadable response' };
    }
    const answers: readonly IDohAnswer[] = Array.isArray(body.Answer) ? body.Answer as IDohAnswer[] : [];
    const matched = answers.some(
      (entry) => (entry.type === undefined || entry.type === 16)
        && typeof entry.data === 'string'
        && unquoteTxt(entry.data).includes(options.verificationToken),
    );
    if (!matched) {
      return {
        verified: false,
        reason: `TXT record for ${txtHost} does not contain "${options.verificationToken}" yet`,
      };
    }
    return { verified: true };
  }
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch {
    // fallback: invalid JSON body returns null -> 400
    return null;
  }
}

function isDisallowedPlatformDomain(domain: string, suffixes: readonly string[] | undefined): boolean {
  if (!suffixes?.length) return false;
  return suffixes.some((raw) => {
    const suffix = raw.trim().toLowerCase();
    return Boolean(suffix) && (domain === suffix || domain.endsWith(`.${suffix}`));
  });
}

async function handlePost(request: Request, here: IProjectDomainsHere, rights: IDomainRights): Promise<Response> {
  const body = await readBody(request);
  const rawDomain = typeof body?.domain === 'string' ? body.domain : '';
  const normalized = ProjectDomainName.normalize(rawDomain);
  if (!normalized) {
    return json(400, { error: { code: 'INVALID_DOMAIN', message: 'Enter a valid public domain name (e.g. shop.yourdomain.com)' } });
  }
  if (isDisallowedPlatformDomain(normalized, here.disallowedSuffixes)) {
    return json(400, { error: { code: 'RESERVED_PLATFORM_DOMAIN', message: 'Cannot attach a platform-owned subdomain as a custom domain' } });
  }
  const added = await here.add(normalized);
  if (!added.ok) {
    const status = added.code === 'DOMAIN_TAKEN' ? 409 : added.code === 'NOT_FOUND' ? 404 : 400;
    return json(status, { error: { code: added.code, message: added.message } });
  }
  const domains = await here.list();
  return json(201, { record: added.record, domains, cnameTarget: here.cnameTarget, ...rights });
}

async function handleVerify(request: Request, here: IProjectDomainsHere, rights: IDomainRights): Promise<Response> {
  const body = await readBody(request);
  const id = typeof body?.id === 'string' ? body.id.trim() : '';
  if (!id) return json(400, { error: { code: 'BAD_REQUEST', message: '"id" is required' } });
  const record = await here.byId(id);
  if (!record) return json(404, { error: { code: 'NOT_FOUND', message: 'Domain not found' } });
  if (record.status === 'verified') {
    const domains = await here.list();
    return json(200, { verified: true, record, domains, cnameTarget: here.cnameTarget, ...rights });
  }
  const check = await DnsOwnershipVerifier.verify({
    domain: record.domain,
    verificationToken: record.verificationToken,
    fetchImpl: here.fetchImpl,
  });
  if (!check.verified) {
    const domains = await here.list();
    return json(200, { verified: false, reason: check.reason, record, domains, cnameTarget: here.cnameTarget, ...rights });
  }
  const updated = await here.markVerified(id);
  if (!updated) return json(404, { error: { code: 'NOT_FOUND', message: 'Domain claim expired or was removed' } });
  here.invalidate?.(updated.domain);
  const domains = await here.list();
  return json(200, { verified: true, record: updated, domains, cnameTarget: here.cnameTarget, ...rights });
}

async function handleDelete(request: Request, here: IProjectDomainsHere, rights: IDomainRights): Promise<Response> {
  const urlId = new URL(request.url).searchParams.get('id')?.trim();
  const body = urlId ? null : await readBody(request);
  const id = urlId || (typeof body?.id === 'string' ? body.id.trim() : '');
  if (!id) return json(400, { error: { code: 'BAD_REQUEST', message: '"id" is required' } });
  const removed = await here.remove(id);
  if (!removed) return json(404, { error: { code: 'NOT_FOUND', message: 'Domain not found' } });
  here.invalidate?.(removed.domain);
  const domains = await here.list();
  return json(200, { domains, cnameTarget: here.cnameTarget, ...rights });
}

/** HTTP handler for `/__mosetta__/domains` (list/add/verify/remove project custom domains). */
export async function handleProjectDomains(
  request: Request,
  here: IProjectDomainsHere | null | undefined,
  rights: IDomainRights,
): Promise<Response> {
  if (!here) return json(501, { error: { code: 'NO_CUSTOM_DOMAINS', message: 'this host does not manage custom domains here' } });
  if (request.method === 'GET') {
    const domains = await here.list();
    return json(200, { domains, cnameTarget: here.cnameTarget, ...rights });
  }
  if (!rights.canManage) return json(403, { error: { code: 'DOMAIN_MANAGEMENT_REQUIRED', message: 'The Manage custom domains permission is required' } });
  if (request.method === 'POST') return handlePost(request, here, rights);
  if (request.method === 'PUT') return handleVerify(request, here, rights);
  if (request.method === 'DELETE') return handleDelete(request, here, rights);
  return json(405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET, POST, PUT, or DELETE' } });
}
