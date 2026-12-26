import { parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { StoreConnectors } from '@mosetta/stores';
import { readReleaseManifestCached } from '../palettes/storeCatalogCache';
import { allowedPalettesOf } from '../palettes/storeCatalogReader';
import { isTrustedSystemPaletteSource, trustedPaletteSourceKeysOf } from '../palettes/systemPaletteOwners';
import type { IProjectConfig } from './project';

const FORGE = '@mosetta/forge';
const ASSETS = new Map([
  ['worker.bundle.mjs', 'text/javascript; charset=utf-8'],
  ['esbuild.wasm', 'application/wasm'],
  ['esbuild.wasm.gz', 'application/gzip'],
  ['typescript.esm.mjs', 'text/javascript; charset=utf-8'],
  ['typescript.esm.mjs.gz', 'application/gzip'],
  ['ts-libs.tgz', 'application/gzip'],
]);
const manifests = new Map<string, readonly ITileDescriptorLike[]>();

function approvedForgeRelease(config: IProjectConfig): { readonly source: string; readonly version: string } | null {
  if (config.disabledDistributions?.includes(FORGE)) return null;
  for (const candidate of trustedPaletteSourceKeysOf(FORGE, config.trustedServiceSources)) {
    const policy = config.paletteCapabilities?.policy(candidate, FORGE);
    if (!policy || policy.required.length === 0 || !policy.required.every((cap) => policy.granted.includes(cap))) continue;
    const version = parseReleaseManifestKey(releaseManifestKeyOf(FORGE, policy.version))?.version ?? null;
    if (!version) continue;
    const source = isTrustedSystemPaletteSource(policy.source, FORGE, config.trustedServiceSources) ? policy.source : candidate;
    return { source, version };
  }
  return null;
}

/** Browser checks and draft uploads require the same enabled release and consent as server builds. */
export function approvedForge(config: IProjectConfig): string | null {
  return approvedForgeRelease(config)?.version ?? null;
}

function releasedName(assets: unknown, name: string): string | undefined {
  if (!Array.isArray(assets)) return undefined;
  const split = name.lastIndexOf('.');
  const prefix = name.slice(0, split) + '_';
  const suffix = name.slice(split);
  return assets.find((item: unknown) => typeof item === 'string' && item.startsWith(prefix)
    && item.endsWith(suffix) && /^[a-f0-9]{8}$/.test(item.slice(prefix.length, -suffix.length))) as string | undefined;
}

function readMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

const missing = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });

function assetResponse(request: Request, upstream: Response, mime: string): Response {
  if (!upstream.ok || request.method === 'HEAD') void upstream.body?.cancel();
  if (!upstream.ok) return missing();
  // This alias changes when the palette is upgraded or disconnected. Only the underlying file is immutable.
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    headers: { 'content-type': mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

/** Workers must load from the site's own origin. Resolve only files declared by the trusted, approved sandbox. */
export async function handleForgeAsset(request: Request, config: IProjectConfig, fileName: string): Promise<Response> {
  const alias = fileName.replace(/_[a-f0-9]{8}(?=\.[^.]+$)/, '');
  const mime = ASSETS.get(alias);
  const approved = approvedForgeRelease(config);
  if (!mime || !approved || !readMethod(request.method)) return missing();
  const { source, version } = approved;
  const allowed = allowedPalettesOf(config.providers, source, 'public-code');
  if (allowed && !allowed.has(FORGE)) return missing();
  const store = new StoreConnectors(config.providers, config.forgeAssetFetch).pickIn(source, 'public-code', 'get');
  if (!store) return missing();
  const key = releaseManifestKeyOf(FORGE, version);
  const entities = await readReleaseManifestCached<ITileDescriptorLike & { assets?: unknown }>(store, key, manifests);
  const tile = `${FORGE}@${version}/sandbox`;
  const name = releasedName(entities?.find((one) => one.id === tile + '/component')?.assets, alias);
  if (!name || ![alias, name].includes(fileName)) return missing();
  return assetResponse(request, await store.get(`${tile}/${name}`), mime);
}
