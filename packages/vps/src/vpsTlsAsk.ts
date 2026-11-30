import { SqlRegistry } from '@mosetta/tenancy';
import type { IProjectRecord, IProjectRegistry, ISqlDatabase } from '@mosetta/tenancy';
import type { IVpsResolvedConfig } from './vpsEnvConfig';

export const VPS_TLS_ASK_PATH = '/__mosetta_vps_tls_ask__';

export interface IVpsTlsAskOptions {
  readonly config: Pick<
    IVpsResolvedConfig,
    'platformDomain' | 'projectsDomain' | 'cabinetHost' | 'authHost' | 'apiHost' | 'idpHost'
  >;
  readonly registryDb: ISqlDatabase | null;
  readonly registry?: Pick<IProjectRegistry, 'bySubdomain' | 'byCustomDomain'> | null;
}

const NO_STORE = { 'cache-control': 'no-store' } as const;

function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: NO_STORE });
}

function systemHostsOf(config: IVpsTlsAskOptions['config']): Set<string> {
  const hosts = new Set<string>();
  const add = (host: string): void => {
    const normalized = host.trim().toLowerCase();
    if (normalized) hosts.add(normalized);
  };
  add(config.platformDomain);
  add(config.cabinetHost);
  add(config.authHost);
  add(config.apiHost);
  add(config.idpHost);
  const base = config.platformDomain.trim().toLowerCase();
  if (base) {
    add(`s3.${base}`);
    add(`code.${base}`);
    add(`cdn.${base}`);
    add(`sites.${base}`);
  }
  return hosts;
}

function isServableProject(project: IProjectRecord | null): boolean {
  return Boolean(project && project.status === 'active' && project.ready !== false && project.mode !== 'dedicated');
}

function extractProjectSubdomain(domain: string, projectsDomain: string): string | null {
  const suffix = projectsDomain ? `.${projectsDomain}` : '';
  if (!suffix || !domain.endsWith(suffix)) return null;
  const sub = domain.slice(0, -suffix.length);
  return sub && !sub.includes('.') ? sub : null;
}

/**
 * Internal Caddy `on_demand_tls` ask endpoint (`GET /__mosetta_vps_tls_ask__?domain=...`).
 *
 * Defense in depth: rejects any request carrying `x-forwarded-for` or `x-real-ip` headers so
 * external traffic routed through a proxy can never probe or abuse this endpoint.
 */
export async function handleVpsTlsAsk(request: Request, options: IVpsTlsAskOptions): Promise<Response> {
  if (request.headers.has('x-forwarded-for') || request.headers.has('x-real-ip')) {
    return textResponse(403, 'Forbidden');
  }
  const url = new URL(request.url);
  const domain = url.searchParams.get('domain')?.trim().toLowerCase() ?? '';
  if (!domain) return textResponse(400, 'Missing domain');

  const { config } = options;
  if (systemHostsOf(config).has(domain)) return textResponse(200, 'OK');

  const registry = options.registry ?? (options.registryDb ? new SqlRegistry(options.registryDb) : null);
  if (!registry) return textResponse(404, 'Not found');

  const projectsDomain = config.projectsDomain.trim().toLowerCase();
  const subdomain = extractProjectSubdomain(domain, projectsDomain);
  try {
    if (subdomain) {
      const project = await registry.bySubdomain(subdomain);
      return isServableProject(project) ? textResponse(200, 'OK') : textResponse(404, 'Not found');
    }
    const project = await registry.byCustomDomain(domain);
    return isServableProject(project) ? textResponse(200, 'OK') : textResponse(404, 'Not found');
  } catch {
    // fallback: fail closed on transient registry errors so unverified domains never receive certs
    return textResponse(503, 'Registry unavailable');
  }
}
