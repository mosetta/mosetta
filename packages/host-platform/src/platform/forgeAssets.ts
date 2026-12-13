import { parseReleaseManifestKey, releaseManifestKeyOf } from '@mosetta/core/catalog';
import type { ITileDescriptorLike } from '@mosetta/core/internal';
import { PRIMARY_TILE_HOST, StoreConnectors } from '@mosetta/stores';
import { readReleaseManifestCached } from '../palettes/storeCatalogCache';
import { allowedPalettesOf } from '../palettes/storeCatalogReader';
import type { IProjectConfig } from './project';

const FORGE = '@mosetta/forge';
const ASSETS = new Map([
  ['worker.bundle.mjs', 'text/javascript; charset=utf-8'],
  ['esbuild.wasm', 'application/wasm'],
  ['typescript.esm.mjs', 'text/javascript; charset=utf-8'],
  ['ts-libs.tgz', 'application/gzip'],
]);
const manifests = new Map<string, readonly ITileDescriptorLike[]>();

/** Browser checks and draft uploads require the same enabled release and consent as server builds. */
export function approvedForge(config: IProjectConfig): string | null {
  if (config.disabledDistributions?.includes(FORGE)) return null;
  const policy = config.paletteCapabilities?.policy(PRIMARY_TILE_HOST, FORGE);
  if (!policy?.granted.includes('host.outbound') || !policy.required.includes('host.outbound')) return null;
  return parseReleaseManifestKey(releaseManifestKeyOf(FORGE, policy.version))?.version ?? null;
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
  const version = approvedForge(config);
  if (!mime || !version || !readMethod(request.method)) return missing();
  const allowed = allowedPalettesOf(config.providers, PRIMARY_TILE_HOST, 'public-code');
  if (allowed && !allowed.has(FORGE)) return missing();
  const store = new StoreConnectors(config.providers, config.forgeAssetFetch).pickIn(PRIMARY_TILE_HOST, 'public-code', 'get');
  if (!store) return missing();
  const key = releaseManifestKeyOf(FORGE, version);
  const entities = await readReleaseManifestCached<ITileDescriptorLike & { assets?: unknown }>(store, key, manifests);
  const tile = `${FORGE}@${version}/sandbox`;
  const name = releasedName(entities?.find((one) => one.id === tile + '/component')?.assets, alias);
  if (!name || ![alias, name].includes(fileName)) return missing();
  return assetResponse(request, await store.get(`${tile}/${name}`), mime);
}
