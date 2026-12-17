import { publishedKeysFrom, statusOf } from '@mosetta/content/policy';
import { ICON_PATH, PUBLISHED_PREFIX, versionPath } from '@mosetta/content/paths';
import { EMPTY_ROOTS, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import { contentBlobDigest, MANIFEST_PATH, projectVariantRoutes, sortManifestRoutes } from '@mosetta/content/manifest';
import type { IVariantDocuments, ISiteManifest, ISiteManifestConfig, ISiteManifestIcon, ISiteManifestPrefab, ISiteManifestRoute } from '@mosetta/content/manifest';
import { parseLanguages } from '@mosetta/content/i18n';
import { ignoredQueryOf } from '@mosetta/content/queryPolicy';
import { projectNamespaceOf } from '@mosetta/content/units';
import { endpointSpecOf } from '@mosetta/content/endpoints';
import { siteIconPointerOf } from '@mosetta/content/siteIcon';
import type { TContentKind, IContentMeta, IContentPublicationCatalog } from '@mosetta/content';

export interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IContentEnv {
  readonly PAGES?: IFetcher;
  readonly FILES?: IFetcher;
  readonly DEV_PALETTES?: IContentPublicationCatalog;
  readonly PREFABS?: IFetcher;
  /** app root, read-only — the runtime `config.json` is read from here */
  readonly APP?: IFetcher;
  /** Trusted host adapter only; never parsed from HTTP or projected into a module. */
  readonly managedRead?: (request: Request, key: string) => Promise<Response>;
}

export const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
export const JSON_HEADERS = { ...CORS, 'Content-Type': 'application/json; charset=utf-8' };

export function devText(status: number, body: string): Response {
  return new Response(body, { status, headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' } });
}

export function devJson(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: JSON_HEADERS });
}

export function bindingFor(env: IContentEnv, collection: TContentKind): IFetcher | undefined {
  return collection === 'pages' ? env.PAGES : env.PREFABS;
}

export async function readJson<T>(binding: IFetcher | undefined, filePath: string): Promise<T | null> {
  if (!binding) return null;
  const res = await binding.fetch(`http://content/${filePath}`);
  if (!res.ok) return null;
  try {
    return (await res.json()) as T;
  } catch {
    // fallback: malformed JSON on disk is treated as an absent document
    return null;
  }
}

export function readMeta(env: IContentEnv, collection: TContentKind, name: string): Promise<IContentMeta | null> {
  return readJson<IContentMeta>(bindingFor(env, collection), `${name}/${collection === 'pages' ? 'page' : 'prefab'}.json`);
}

/** names of the collection's entities: directories that have a meta */
export async function entityNames(env: IContentEnv, collection: TContentKind): Promise<string[]> {
  const binding = bindingFor(env, collection);
  if (!binding) return [];
  const res = await binding.fetch('http://content/');
  if (!res.ok) return [];
  const entries = (await res.json()) as { name: string; type: string }[];
  const names: string[] = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry.type !== 'directory') continue;
    if (await readMeta(env, collection, entry.name)) names.push(entry.name);
  }
  return names.sort();
}

/** the route table: derived from the metas ON DISK — a publish is visible without a rebuild */
export async function publishedKeys(env: IContentEnv): Promise<string[]> {
  const names = await entityNames(env, 'pages');
  const entities = [];
  for (const name of names) {
    const meta = await readMeta(env, 'pages', name);
    const doc = meta && typeof meta.live === 'number'
      ? await readJson<{ pattern?: unknown }>(env.PAGES, `${name}/versions/${meta.live}.json`)
      : null;
    entities.push({ name, meta, doc });
  }
  return publishedKeysFrom(entities);
}

/** The project's roots derived from the live revisions on disk. */
export async function derivedRoots(env: IContentEnv): Promise<unknown> {
  let file = EMPTY_ROOTS;
  for (const collection of ['pages', 'prefabs'] as const) {
    for (const name of await entityNames(env, collection)) {
      const meta = await readMeta(env, collection, name);
      if (!meta || typeof meta.live !== 'number') continue;
      const doc = await readJson<unknown>(bindingFor(env, collection), `${name}/versions/${meta.live}.json`);
      if (doc) file = withRootsEntry(file, collection, name, rootsEntryOf(collection, doc));
    }
  }
  return file;
}

async function readEntityJson<T>(env: IContentEnv, collection: TContentKind, rel: string): Promise<T | null> {
  if (env.managedRead) {
    const key = `${collection}/${rel}`;
    const res = await env.managedRead(new Request(`http://content/${key}`), key);
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    try {
      return (await res.json()) as T;
    } catch {
      // fallback: malformed entity JSON is treated as absent
      return null;
    }
  }
  return readJson<T>(bindingFor(env, collection), rel);
}

async function readManifestConfig(env: IContentEnv): Promise<ISiteManifestConfig> {
  const rawConfig = await readJson<Record<string, unknown>>(env.APP, 'config.json');
  const langs = rawConfig && rawConfig.languages !== undefined ? parseLanguages(rawConfig).languages : undefined;
  const namespace = projectNamespaceOf(rawConfig);
  const rawCache = (rawConfig as { cache?: { ignoreQuery?: unknown } } | null)?.cache;
  const ignoredQueryParams = Array.isArray(rawCache?.ignoreQuery) ? ignoredQueryOf(rawConfig) : undefined;
  return {
    ...(langs !== undefined ? { languages: langs } : {}),
    ...(namespace !== null ? { namespace } : {}),
    ...(ignoredQueryParams !== undefined ? { ignoredQueryParams } : {}),
  };
}

async function readManifestIcon(env: IContentEnv): Promise<ISiteManifestIcon | null> {
  if (!env.managedRead) return null;
  const iconRes = await env.managedRead(new Request(`http://content/${ICON_PATH}`), ICON_PATH);
  if (iconRes.ok) return siteIconPointerOf(await iconRes.json().catch(() => null));
  await iconRes.body?.cancel();
  return null;
}

async function readLiveDoc(env: IContentEnv, collection: TContentKind, name: string): Promise<{ readonly rev: number; readonly doc: Record<string, unknown> } | null> {
  const metaFile = collection === 'pages' ? 'page.json' : 'prefab.json';
  const meta = await readEntityJson<IContentMeta>(env, collection, `${name}/${metaFile}`);
  if (!meta || typeof meta.live !== 'number') return null;
  if (meta.versions && statusOf(meta, meta.live) !== 'published') return null;
  const doc = await readEntityJson<Record<string, unknown>>(env, collection, `${name}/versions/${meta.live}.json`);
  return doc ? { rev: meta.live, doc } : null;
}

/**
 * Synthesizes `manifest.json` on the fly from the dev workspace (`pages/`, `prefabs/`, `config.json`,
 * and managed icon state).
 */
export async function synthesizeManifest(env: IContentEnv): Promise<{ readonly body: string; readonly etag: string }> {
  const [config, icon] = await Promise.all([readManifestConfig(env), readManifestIcon(env)]);
  let roots = EMPTY_ROOTS;
  const routes: ISiteManifestRoute[] = [];
  const docs: IVariantDocuments = { pages: {}, prefabs: {}, namespace: config.namespace };
  for (const name of await entityNames(env, 'pages')) {
    const live = await readLiveDoc(env, 'pages', name);
    if (!live) continue;
    const entry = rootsEntryOf('pages', live.doc);
    roots = withRootsEntry(roots, 'pages', name, entry);
    if (typeof live.doc.pattern === 'string' && live.doc.pattern.startsWith('/')) {
      const spec = endpointSpecOf(live.doc);
      if (!spec) docs.pages[name] = live.doc;
      routes.push({
        pattern: live.doc.pattern,
        name,
        rev: live.rev,
        blob: versionPath('pages', name, live.rev),
        ...(spec ? { endpoint: spec.kind } : {}),
        ...(entry.private ? { private: true } : {}),
      });
    }
  }
  const prefabs: Record<string, ISiteManifestPrefab> = {};
  for (const name of await entityNames(env, 'prefabs')) {
    const live = await readLiveDoc(env, 'prefabs', name);
    if (!live) continue;
    if (live.doc.root) docs.prefabs[name] = live.doc.root;
    roots = withRootsEntry(roots, 'prefabs', name, rootsEntryOf('prefabs', live.doc));
    prefabs[name] = { rev: live.rev, blob: versionPath('prefabs', name, live.rev) };
  }
  const sortedRoutes = sortManifestRoutes(await projectVariantRoutes({
    release: (key) => readJson(env.FILES, `current/public/${key}`),
    attached: env.DEV_PALETTES,
  }, docs, routes));
  const generation = contentBlobDigest(JSON.stringify({ config, icon, routes: sortedRoutes, prefabs, roots }));
  const manifest: ISiteManifest = {
    version: 1,
    revision: 1,
    generation,
    config,
    icon,
    routes: sortedRoutes,
    gone: [],
    prefabs,
    roots,
  };
  return { body: JSON.stringify(manifest), etag: `"${generation.slice(0, 16)}"` };
}

function headEtagOf(res: Response): string {
  return `"${res.headers.get('last-modified') ?? ''}-${res.headers.get('content-length') ?? ''}"`;
}

async function walkCollection(
  binding: IFetcher,
  target: { readonly coll: string; readonly rel: string; readonly prefix: string },
  out: { Key: string; Size: number; ETag: string }[],
): Promise<void> {
  const res = await binding.fetch(`http://content/${target.rel}`);
  if (!res.ok) return;
  const entries = (await res.json().catch(() => null)) as { name: string; type: string }[] | null;
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    const child = `${target.rel}${entry.name}`;
    if (entry.type === 'directory') {
      await walkCollection(binding, { coll: target.coll, rel: `${child}/`, prefix: target.prefix }, out);
      continue;
    }
    const key = `${target.coll}/${child}`;
    if (!key.startsWith(target.prefix)) continue;
    const head = await binding.fetch(`http://content/${child}`);
    out.push({ Key: key, Size: Number(head.headers.get('content-length') ?? 0), ETag: headEtagOf(head) });
    await head.arrayBuffer();
  }
}

/** Source keys under a prefix — an honest S3 `list` of the `content` store. */
export async function listContentKeys(env: IContentEnv, prefix: string): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const out: { Key: string; Size: number; ETag: string }[] = [];
  for (const coll of ['pages', 'prefabs'] as const) {
    const binding = bindingFor(env, coll);
    if (binding && (`${coll}/`.startsWith(prefix) || prefix.startsWith(`${coll}/`))) {
      await walkCollection(binding, { coll, rel: '', prefix }, out);
    }
  }
  if (PUBLISHED_PREFIX.startsWith(prefix) || prefix.startsWith(PUBLISHED_PREFIX)) {
    for (const bare of await publishedKeys(env)) {
      const key = `${PUBLISHED_PREFIX}${bare}`;
      if (key.startsWith(prefix)) out.push({ Key: key, Size: 0, ETag: `"${key}"` });
    }
  }
  if (MANIFEST_PATH.startsWith(prefix)) {
    const { body, etag } = await synthesizeManifest(env);
    out.push({ Key: MANIFEST_PATH, Size: new TextEncoder().encode(body).byteLength, ETag: etag });
  }
  if (env.APP && 'config.json'.startsWith(prefix)) {
    const res = await env.APP.fetch('http://app/config.json');
    if (res.ok) out.push({ Key: 'config.json', Size: Number(res.headers.get('content-length') ?? 0), ETag: headEtagOf(res) });
    await res.arrayBuffer();
  }
  return out.sort((a, b) => a.Key.localeCompare(b.Key));
}
