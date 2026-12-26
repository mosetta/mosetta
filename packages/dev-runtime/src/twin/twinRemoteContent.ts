// Remote site discovery and read-only snapshot helpers over the unified Capabilities HTTP API (`/__mosetta__/capabilities/*`).
import { parsePublishedKey } from '@mosetta/content/paths';
import { CAPABILITIES_API_PREFIX, READ_ONLY_SITE_CAPABILITIES } from '@mosetta/host-platform/dev-palettes';
import type { ICapabilitiesPaletteEntry, ICapabilitiesSiteSnapshot } from '@mosetta/host-platform/dev-palettes';
import type { ICachedSiteMediaRecord, ICachedSitePageRecord } from './twinCache';

export interface IRemoteAuthConfig {
  readonly siteOrigin: string;
  readonly subdomain: string;
  readonly cabinetOrigin?: string | null;
  readonly apiOrigin?: string | null;
  readonly codeOrigin?: string | null;
  readonly token?: string | null;
  readonly allowedTokenOrigins: ReadonlySet<string>;
  readonly remoteWrite?: boolean;
  readonly downscoped?: boolean;
}

const ENTITY_NAME_RE = /^[a-z][A-Za-z0-9]{0,199}$/;
const READ_ONLY_SCOPE_HEADER = READ_ONLY_SITE_CAPABILITIES.join(',');
const SYSTEM_FALLBACK_PALETTES: readonly [string, string][] = [
  ['@mosetta/editor', 'editor'], ['@mosetta/ui-kit-react', 'ui-kit'], ['@mosetta/media-library', 'media'],
  ['@mosetta/experiments', 'experiments'], ['@mosetta/blog-kit', 'blog-kit'], ['@mosetta/i18n-kit', 'i18n-kit'],
];

export function authHeadersFor(url: string, auth: IRemoteAuthConfig): Record<string, string> {
  if (!auth.token) return {};
  try {
    if (auth.allowedTokenOrigins.has(new URL(url).origin)) return { authorization: `Bearer ${auth.token}` };
  } catch {
    // safe: malformed URL receives no credentials
  }
  return {};
}

/** Builds Capabilities HTTP API headers, adding explicit read-only downscope headers whenever `--remote-write` is off. */
export function capabilitiesHeadersFor(url: string, auth: IRemoteAuthConfig): Record<string, string> {
  return {
    ...authHeadersFor(url, auth),
    ...(auth.remoteWrite ? {} : { 'x-mosetta-capabilities-mode': 'read-only', 'x-mosetta-capabilities': READ_ONLY_SCOPE_HEADER }),
  };
}

/** Attempts to downscope the CLI's `mosetta login` token to `*.read` via `POST /__mosetta__/capabilities/downscope`. */
export async function downscopeRemoteToken(
  fetchImpl: typeof fetch,
  auth: IRemoteAuthConfig,
): Promise<IRemoteAuthConfig> {
  if (auth.remoteWrite || !auth.token) return auth;
  const url = `${auth.siteOrigin.replace(/\/+$/, '')}${CAPABILITIES_API_PREFIX}/downscope`;
  const authHeaders = authHeadersFor(url, auth);
  if (!authHeaders.authorization) return auth;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json; charset=utf-8', accept: 'application/json' },
      body: JSON.stringify({ capabilities: READ_ONLY_SITE_CAPABILITIES }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return auth;
    }
    const body = (await res.json().catch(() => null)) as { readonly accessToken?: unknown } | null;
    if (typeof body?.accessToken === 'string' && body.accessToken.length > 0) {
      return { ...auth, token: body.accessToken, downscoped: true };
    }
  } catch {
    // fallback: server without delegation endpoint still enforces x-mosetta-capabilities-mode: read-only + local host guard
  }
  return auth;
}

async function fetchJsonOptional<T>(fetchImpl: typeof fetch, url: string, auth: IRemoteAuthConfig): Promise<{ readonly status: number; readonly body: T | null }> {
  const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json', ...capabilitiesHeadersFor(url, auth) }, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status, body: null };
  }
  try {
    return { status: res.status, body: (await res.json()) as T };
  } catch {
    // fallback: non-JSON response treated as absent
    return { status: res.status, body: null };
  }
}

function parseMcpChunk<T>(chunk: string): T | null {
  try {
    const rpc = JSON.parse(chunk) as {
      readonly result?: {
        readonly isError?: boolean;
        readonly structuredContent?: unknown;
        readonly content?: readonly { readonly type?: string; readonly text?: string }[];
      };
    };
    if (rpc.result?.isError) return null;
    if (rpc.result?.structuredContent !== undefined) return rpc.result.structuredContent as T;
    const textItem = rpc.result?.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
    return textItem?.text ? (JSON.parse(textItem.text) as T) : null;
  } catch {
    // safe: ignore non-JSON SSE keepalive/event lines
    return null;
  }
}

export async function callReadOnlyMcp<T>(options: {
  readonly fetchImpl: typeof fetch;
  readonly apiOrigin: string;
  readonly token: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}): Promise<T | null> {
  const res = await options.fetchImpl(`${options.apiOrigin.replace(/\/+$/, '')}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: options.name, arguments: options.args } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const text = await res.text();
  const lines = text.includes('\ndata:') || text.startsWith('data:')
    ? text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
    : [text];
  for (const chunk of lines) {
    if (!chunk) continue;
    const parsed = parseMcpChunk<T>(chunk);
    if (parsed !== null) return parsed;
  }
  return null;
}

function buildLegacyPalettes(
  subdomain: string,
  catalog: { readonly catalog?: string; readonly palettes?: readonly string[] } | null,
  codeOrigin: string | null | undefined,
): ICapabilitiesPaletteEntry[] {
  const palettes: ICapabilitiesPaletteEntry[] = [];
  const seen = new Set<string>();
  if (catalog?.catalog) {
    for (const pkg of catalog.palettes ?? []) {
      seen.add(pkg);
      palettes.push({ palette: pkg, source: subdomain, publicBase: catalog.catalog, hasPrivateCode: false });
    }
  }
  if (!codeOrigin) return palettes;
  const codeBase = codeOrigin.replace(/\/+$/, '');
  for (const [palette, source] of SYSTEM_FALLBACK_PALETTES) {
    if (seen.has(palette)) continue;
    seen.add(palette);
    palettes.push({ palette, source, publicBase: `${codeBase}/projects/${source}/`, hasPrivateCode: false });
  }
  return palettes;
}

async function discoverLegacyTwinDescriptor(fetchImpl: typeof fetch, auth: IRemoteAuthConfig): Promise<ICapabilitiesSiteSnapshot> {
  const site = auth.siteOrigin.replace(/\/+$/, '');
  const [projectRes, catalogRes] = await Promise.all([
    fetchJsonOptional<{
      readonly publicOrigin?: string;
      readonly platformOrigin?: string | null;
      readonly disabledDistributions?: readonly string[];
    }>(fetchImpl, `${site}/__mosetta__/project`, auth),
    fetchJsonOptional<{
      readonly project?: string;
      readonly catalog?: string;
      readonly palettes?: readonly string[];
    }>(fetchImpl, `${site}/.well-known/mosetta-catalog.json`, auth),
  ]);
  const subdomain = catalogRes.body?.project || auth.subdomain || 'site';
  return {
    version: 1,
    site: {
      id: subdomain, subdomain, namespace: subdomain, origin: site,
      publicOrigin: projectRes.body?.publicOrigin ?? site,
      platformOrigin: projectRes.body?.platformOrigin ?? auth.cabinetOrigin ?? null,
      apiOrigin: auth.apiOrigin ?? null,
    },
    capabilities: READ_ONLY_SITE_CAPABILITIES,
    readOnly: !auth.remoteWrite,
    disabledDistributions: projectRes.body?.disabledDistributions ?? [],
    disabledExtensions: [],
    palettes: buildLegacyPalettes(subdomain, catalogRes.body, auth.codeOrigin),
    servedServices: [],
    declaredSecrets: [],
    mediaBase: `${site}/__mosetta__/media/resource/`,
  };
}

/** Fetches the remote site's capabilities snapshot via `GET /__mosetta__/capabilities`, falling back to public metadata. */
export async function fetchRemoteTwinDescriptor(
  fetchImpl: typeof fetch,
  auth: IRemoteAuthConfig,
): Promise<{ readonly descriptor: ICapabilitiesSiteSnapshot; readonly privateCodeBase: string | null }> {
  const site = auth.siteOrigin.replace(/\/+$/, '');
  const capUrl = `${site}${CAPABILITIES_API_PREFIX}`;
  const res = await fetchJsonOptional<ICapabilitiesSiteSnapshot>(fetchImpl, capUrl, auth);
  if (res.status === 200 && res.body?.version === 1) {
    return { descriptor: res.body, privateCodeBase: `${site}${CAPABILITIES_API_PREFIX}/code/` };
  }
  return { descriptor: await discoverLegacyTwinDescriptor(fetchImpl, auth), privateCodeBase: null };
}

async function pullMcpKind(
  fetchImpl: typeof fetch,
  ctx: { readonly apiOrigin: string; readonly token: string; readonly subdomain: string },
  kind: 'pages' | 'prefabs',
): Promise<ICachedSitePageRecord[]> {
  const listed = await callReadOnlyMcp<{ readonly name?: string; readonly scopeId?: string; readonly locked?: boolean; readonly live?: number }[]>({
    fetchImpl, apiOrigin: ctx.apiOrigin, token: ctx.token, name: 'list_pages', args: { site: ctx.subdomain, kind },
  });
  const out: ICachedSitePageRecord[] = [];
  for (const item of listed ?? []) {
    if (!item?.name || !ENTITY_NAME_RE.test(item.name) || typeof item.live !== 'number') continue;
    const read = await callReadOnlyMcp<{ readonly page?: Record<string, unknown>; readonly document?: Record<string, unknown> }>({
      fetchImpl, apiOrigin: ctx.apiOrigin, token: ctx.token, name: 'read_page',
      args: { site: ctx.subdomain, kind, name: item.name, format: 'full' },
    });
    const doc = read?.page ?? read?.document;
    if (!doc || typeof doc !== 'object') continue;
    out.push({ kind, name: item.name, scopeId: item.scopeId || 'common', locked: item.locked === true, rev: item.live, doc });
  }
  return out;
}

async function pullMcpMedia(
  fetchImpl: typeof fetch,
  ctx: { readonly apiOrigin: string; readonly token: string; readonly subdomain: string },
): Promise<ICachedSiteMediaRecord[]> {
  const listed = await callReadOnlyMcp<{
    readonly items?: readonly {
      readonly resourceId?: string; readonly incarnation?: string; readonly sha256?: string; readonly type?: string;
      readonly name?: string; readonly size?: number; readonly scopeId?: string; readonly published?: boolean; readonly publicUrl?: string;
    }[];
  }>({ fetchImpl, apiOrigin: ctx.apiOrigin, token: ctx.token, name: 'list_media', args: { site: ctx.subdomain } });
  const media: ICachedSiteMediaRecord[] = [];
  for (const item of listed?.items ?? []) {
    if (!item?.resourceId || !item.incarnation || !item.type) continue;
    media.push({
      resourceId: item.resourceId, incarnation: item.incarnation, sha256: item.sha256, contentType: item.type,
      name: item.name, size: item.size, scopeId: item.scopeId || 'common', isPublic: item.published === true, publicUrl: item.publicUrl,
    });
  }
  return media;
}

async function pullPublishedPagesFromBase(
  fetchImpl: typeof fetch,
  auth: IRemoteAuthConfig,
  contentBase: string,
): Promise<ICachedSitePageRecord[]> {
  const listRes = await fetchJsonOptional<readonly string[]>(fetchImpl, `${contentBase}/published/`, auth);
  if (!Array.isArray(listRes.body)) return [];
  const pages: ICachedSitePageRecord[] = [];
  for (const key of listRes.body) {
    const parsed = parsePublishedKey(key);
    if (!parsed || !ENTITY_NAME_RE.test(parsed.name)) continue;
    const docRes = await fetchJsonOptional<Record<string, unknown>>(
      fetchImpl, `${contentBase}/pages/${encodeURIComponent(parsed.name)}/${parsed.rev}.json`, auth,
    );
    if (docRes.body && typeof docRes.body === 'object') {
      pages.push({ kind: 'pages', name: parsed.name, scopeId: 'common', rev: parsed.rev, doc: docRes.body });
    }
  }
  return pages;
}

/** Pulls read-only pages, prefabs, and media inventory via MCP, Capabilities HTTP API, or public published routes. */
export async function pullRemoteReadOnlySnapshot(
  fetchImpl: typeof fetch, auth: IRemoteAuthConfig, subdomain: string,
): Promise<{ readonly pages: ICachedSitePageRecord[]; readonly prefabs: ICachedSitePageRecord[]; readonly media: ICachedSiteMediaRecord[] }> {
  if (auth.apiOrigin && auth.token && auth.allowedTokenOrigins.has(new URL(auth.apiOrigin).origin)) {
    const ctx = { apiOrigin: auth.apiOrigin, token: auth.token, subdomain };
    const [pages, prefabs, media] = await Promise.all([
      pullMcpKind(fetchImpl, ctx, 'pages'),
      pullMcpKind(fetchImpl, ctx, 'prefabs'),
      pullMcpMedia(fetchImpl, ctx),
    ]);
    if (pages.length > 0 || prefabs.length > 0 || media.length > 0) return { pages, prefabs, media };
  }
  const site = auth.siteOrigin.replace(/\/+$/, '');
  const viaCaps = await pullPublishedPagesFromBase(fetchImpl, auth, `${site}${CAPABILITIES_API_PREFIX}/content`);
  if (viaCaps.length > 0) return { pages: viaCaps, prefabs: [], media: [] };
  return { pages: await pullPublishedPagesFromBase(fetchImpl, auth, `${site}/__mosetta__`), prefabs: [], media: [] };
}
