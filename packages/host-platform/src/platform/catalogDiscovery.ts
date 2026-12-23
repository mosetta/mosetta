import { publicBaseOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type { IProjectRecord } from '@mosetta/tenancy';

export const WELL_KNOWN_CATALOG_PATH = '/.well-known/mosetta-catalog.json';

export interface ICatalogDiscoveryDocument {
  readonly version: 1;
  readonly project: string;
  readonly origin: string;
  readonly catalog: string;
  readonly palettes: readonly string[];
  readonly palette?: string;
}

/** Resolves a project's own public catalog discovery metadata from its providers and owned palettes. */
export function catalogDiscoveryForProject(
  project: Pick<IProjectRecord, 'subdomain' | 'palettes' | 'paletteOwners'>,
  providers: readonly IStoreConnector[],
  origin: string,
): ICatalogDiscoveryDocument | null {
  const ownPalettes = (project.palettes ?? []).filter((brand) => {
    const owner = project.paletteOwners?.[brand];
    return !owner || owner === project.subdomain;
  });
  const ownBase = publicBaseOf(providers, project.subdomain);
  const base = ownBase || publicBaseOf(providers);
  if (!base) return null;
  const catalog = base.endsWith('/') ? base : `${base}/`;
  return {
    version: 1,
    project: project.subdomain,
    origin: origin.replace(/\/+$/, ''),
    catalog,
    palettes: ownPalettes,
    ...(ownPalettes.length === 1 ? { palette: ownPalettes[0] } : {}),
  };
}

/** Public read-only `GET /.well-known/mosetta-catalog.json` responder with CORS headers. */
export function handleCatalogDiscovery(request: Request, doc: ICatalogDiscoveryDocument | null | undefined): Response {
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'public, max-age=60',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'x-content-type-options': 'nosniff',
  };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, HEAD, OPTIONS' } });
  }
  if (!doc) return Response.json({ error: { code: 'NO_CATALOG', message: 'This project does not publish a public tile catalog' } }, { status: 404, headers });
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(doc), { status: 200, headers });
}
