import { parseContentPath, metaRejection, draftRejection, statusOf, publishedKeysFrom, IMMUTABLE } from '@mosetta/content/policy';
import { GONE_PREFIX, ICON_PATH, PUBLISHED_PREFIX, versionPath } from '@mosetta/content/paths';
import { EMPTY_ROOTS, ROOTS_PATH, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import { contentBlobDigest, MANIFEST_PATH, sortManifestRoutes } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestConfig, ISiteManifestIcon, ISiteManifestPrefab, ISiteManifestRoute } from '@mosetta/content/manifest';
import { parseLanguages } from '@mosetta/content/i18n';
import { ignoredQueryOf } from '@mosetta/content/queryPolicy';
import { projectNamespaceOf } from '@mosetta/content/units';
import { endpointSpecOf } from '@mosetta/content/endpoints';
import { siteIconPointerOf } from '@mosetta/content/siteIcon';
import type { ContentKind, IContentMeta } from '@mosetta/content';

/**
 * The CONTENT CHANNEL inside the dev worker.
 *
 * Previously the node provider owned the source folders: an action isolate reached it over HTTP
 * and the worker proxied that. But workerd's `disk` service supports writes too
 * (`writable = true`, verified by a spike: PUT creates nested directories, DELETE is recursive),
 * so the worker itself can own the sources — and the node server becomes unnecessary in dev.
 *
 * Write boundaries are held by CONFIG, not code: the bindings point exactly at the app's
 * `pages/` and `prefabs/` (plus a read-only root for `config.json`). The worker physically
 * cannot write into source code — stronger than the old regex check.
 *
 * Revision rules are shared (`@mosetta/content/policy`): the prod provider will apply the same.
 */

interface IFetcher {
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface IContentEnv {
  readonly PAGES?: IFetcher;
  readonly PREFABS?: IFetcher;
  /** app root, read-only — the runtime `config.json` is read from here */
  readonly APP?: IFetcher;
  /** Trusted host adapter only; never parsed from HTTP or projected into a module. */
  readonly managedRead?: (request: Request, key: string) => Promise<Response>;
}

const CONTENT_PREFIX = '/__mosetta__/content/';

/** One URL-path read for both authorization and dispatch; downstream must not decode it again. */
export function devPathOf(url: URL): string | null {
  try {
    const path = decodeURIComponent(url.pathname);
    // eslint-disable-next-line no-control-regex
    if (/[\\\u0000-\u001f\u007f]/.test(path) || path.split('/').some((segment) => segment === '.' || segment === '..')) return null;
    return path;
  } catch {
    return null;
  }
}
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
const JSON_HEADERS = { ...CORS, 'Content-Type': 'application/json; charset=utf-8' };

const text = (status: number, body: string) => new Response(body, { status, headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' } });
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: JSON_HEADERS });

const bindingFor = (env: IContentEnv, collection: ContentKind) => (collection === 'pages' ? env.PAGES : env.PREFABS);

async function readJson<T>(binding: IFetcher | undefined, filePath: string): Promise<T | null> {
  if (!binding) return null;
  const res = await binding.fetch(`http://content/${filePath}`);
  if (!res.ok) return null;
  try {
    return (await res.json()) as T;
  } catch {
    return null; // malformed json on disk — the channel treats it as "no document"
  }
}

function readMeta(env: IContentEnv, collection: ContentKind, name: string): Promise<IContentMeta | null> {
  return readJson<IContentMeta>(bindingFor(env, collection), `${name}/${collection === 'pages' ? 'page' : 'prefab'}.json`);
}

/** names of the collection's entities: directories that have a meta */
async function entityNames(env: IContentEnv, collection: ContentKind): Promise<string[]> {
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
async function publishedKeys(env: IContentEnv): Promise<string[]> {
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

/**
 * The project's roots (ADR-0052), DERIVED from the live revisions on disk — the prod store keeps
 * the file a publish writes, dev reads the truth anew (a publish is visible without a rebuild).
 */
async function derivedRoots(env: IContentEnv): Promise<unknown> {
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

async function readEntityJson<T>(env: IContentEnv, collection: ContentKind, rel: string): Promise<T | null> {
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
      return null;
    }
  }
  return readJson<T>(bindingFor(env, collection), rel);
}

/**
 * Synthesizes `manifest.json` on the fly from the dev workspace (`pages/`, `prefabs/`, `config.json`,
 * and managed icon state). Keeps repositories on human-readable disk files while serving the exact
 * native `ISiteManifest` contract.
 */
async function synthesizeManifest(env: IContentEnv): Promise<{ readonly body: string; readonly etag: string }> {
  const rawConfig = await readJson<Record<string, unknown>>(env.APP, 'config.json');
  const langs = rawConfig && rawConfig.languages !== undefined ? parseLanguages(rawConfig).languages : undefined;
  const namespace = projectNamespaceOf(rawConfig);
  const rawCache = (rawConfig as { cache?: { ignoreQuery?: unknown } } | null)?.cache;
  const ignoredQueryParams = Array.isArray(rawCache?.ignoreQuery) ? ignoredQueryOf(rawConfig) : undefined;
  const config: ISiteManifestConfig = {
    ...(langs !== undefined ? { languages: langs } : {}),
    ...(namespace !== null ? { namespace } : {}),
    ...(ignoredQueryParams !== undefined ? { ignoredQueryParams } : {}),
  };

  let icon: ISiteManifestIcon | null = null;
  if (env.managedRead) {
    const iconRes = await env.managedRead(new Request(`http://content/${ICON_PATH}`), ICON_PATH);
    if (iconRes.ok) {
      icon = siteIconPointerOf(await iconRes.json().catch(() => null));
    } else {
      await iconRes.body?.cancel();
    }
  }

  let roots = EMPTY_ROOTS;
  const routes: ISiteManifestRoute[] = [];
  for (const name of await entityNames(env, 'pages')) {
    const meta = await readEntityJson<IContentMeta>(env, 'pages', `${name}/page.json`);
    if (!meta || typeof meta.live !== 'number') continue;
    if (meta.versions && statusOf(meta, meta.live) !== 'published') continue;
    const doc = await readEntityJson<Record<string, unknown>>(env, 'pages', `${name}/versions/${meta.live}.json`);
    if (!doc) continue;
    roots = withRootsEntry(roots, 'pages', name, rootsEntryOf('pages', doc));
    if (typeof doc.pattern === 'string' && doc.pattern.startsWith('/')) {
      const spec = endpointSpecOf(doc);
      routes.push({
        pattern: doc.pattern,
        name,
        rev: meta.live,
        blob: versionPath('pages', name, meta.live),
        ...(spec ? { endpoint: spec.kind } : {}),
      });
    }
  }

  const prefabs: Record<string, ISiteManifestPrefab> = {};
  for (const name of await entityNames(env, 'prefabs')) {
    const meta = await readEntityJson<IContentMeta>(env, 'prefabs', `${name}/prefab.json`);
    if (!meta || typeof meta.live !== 'number') continue;
    if (meta.versions && statusOf(meta, meta.live) !== 'published') continue;
    const doc = await readEntityJson<Record<string, unknown>>(env, 'prefabs', `${name}/versions/${meta.live}.json`);
    if (!doc) continue;
    roots = withRootsEntry(roots, 'prefabs', name, rootsEntryOf('prefabs', doc));
    prefabs[name] = { rev: meta.live, blob: versionPath('prefabs', name, meta.live) };
  }

  const sortedRoutes = sortManifestRoutes(routes);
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
  const body = JSON.stringify(manifest);
  const etag = `"${generation.slice(0, 16)}"`;
  return { body, etag };
}

/**
 * A single object of the `content` store: GET/PUT/DELETE with the revision policy. One shared
 * implementation for TWO URL surfaces — the legacy content channel `/__mosetta__/content/<rel>`
 * and the S3 entry `/__mosetta_s3__/content/<rel>`.
 */
export async function contentObject(request: Request, rel: string, env: IContentEnv): Promise<Response> {
  if (rel === MANIFEST_PATH) {
    if (request.method === 'PUT' || request.method === 'DELETE') return json({ derived: rel });
    if (request.method !== 'GET') return text(405, 'method not allowed');
    const { body, etag } = await synthesizeManifest(env);
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
    }
    return new Response(body, { headers: { ...JSON_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' } });
  }

  // the app's runtime config is a REGULAR object of the content store; its source is read-only
  // (the app root): the coder edits it in the repository, not the editor
  if (rel === 'config.json') {
    if (request.method !== 'GET') return text(405, 'config.json is read-only');
    const res = await env.APP?.fetch('http://app/config.json');
    if (!res?.ok) return text(404, 'no app config');
    return new Response(res.body, { headers: JSON_HEADERS });
  }

  // publish markers: the prod store holds real ones, dev DERIVES the listing from the metas —
  // a marker write or delete is accepted and changes nothing, a read has nothing to show
  if (rel.startsWith(PUBLISHED_PREFIX)) {
    if (request.method === 'PUT' || request.method === 'DELETE') return json({ derived: rel });
    return text(404, 'content: markers are derived from the metas here');
  }
  // the roots are derived here, like the publish markers: a write is accepted and changes nothing
  if (rel === ROOTS_PATH) {
    if (request.method === 'PUT' || request.method === 'DELETE') return json({ derived: rel });
    return json(await derivedRoots(env));
  }
  // gone markers are the prod store's: dev accepts and forgets them — a deleted page is a 404 here
  if (rel.startsWith(GONE_PREFIX)) {
    if (request.method === 'PUT' || request.method === 'DELETE') return json({ ignored: rel });
    return text(404, 'content: gone markers are not kept in dev');
  }

  if (env.managedRead && (rel === 'icon.json' || rel === 'generation.json' || /^icons\/[a-f0-9]{12}\.json$/.test(rel))) {
    if (request.method !== 'GET') return text(403, 'Use typed site icon commands');
    return env.managedRead(request, rel);
  }

  const target = parseContentPath(rel);
  if (!target) return text(400, 'bad content path');
  const binding = bindingFor(env, target.collection);
  if (!binding) return text(501, 'content channel not configured');
  const objectUrl = `http://content/${rel.slice(target.collection.length + 1)}`;

  if (request.method === 'GET') {
    if (target.kind === 'list') return json(await entityNames(env, target.collection));
    if (target.kind === 'draftList') {
      const res = await binding.fetch(`http://content/${target.name}/drafts/`);
      if (!res.ok) return json([]); // no drafts folder yet — an empty listing, not an error
      const entries = (await res.json().catch(() => null)) as { name: string; type: string }[] | null;
      const ids = (Array.isArray(entries) ? entries : [])
        .filter((e) => e.type !== 'directory' && e.name.endsWith('.json'))
        .map((e) => e.name.slice(0, -'.json'.length))
        .sort();
      return json(ids);
    }
    if (env.managedRead) {
      const managed = await env.managedRead(request, rel);
      return new Response(managed.body, { status: managed.status, headers: { ...JSON_HEADERS, ...Object.fromEntries(managed.headers),
        'Access-Control-Expose-Headers': 'etag,x-mosetta-resource-target' } });
    }
    const res = await binding.fetch(objectUrl);
    if (!res.ok) return text(404, 'content: not found');
    return new Response(res.body, { headers: JSON_HEADERS });
  }

  if (request.method === 'PUT') {
    if (target.kind !== 'meta' && target.kind !== 'version' && target.kind !== 'draft') {
      return text(400, 'bad content path');
    }
    const body = await request.text();
    let value: unknown;
    try {
      value = JSON.parse(body); // reject invalid json BEFORE touching the disk
    } catch (e) {
      return text(400, `invalid content: ${(e as Error).message}`);
    }
    const meta = await readMeta(env, target.collection, target.name);
    if (target.kind === 'meta') {
      const rejection = metaRejection(meta, value);
      if (rejection) return text(409, `content: ${rejection}`);
    } else if (target.kind === 'version') {
      // versions the meta knows are published/archived — immutable; unknown revs are the
      // in-flight publish copy and may be written
      if (IMMUTABLE.has(statusOf(meta, target.rev) ?? '')) {
        return text(409, `content: revision ${target.rev} is ${statusOf(meta, target.rev)} (immutable)`);
      }
    } else {
      // drafts belong to an existing entity, and every write must continue the seq chain —
      // 412 (precondition failed) is the optimistic-concurrency refusal, distinct from 409
      if (!meta) return text(404, `content: ${target.collection}/${target.name} does not exist`);
      const stored = await readJson<unknown>(binding, `${target.name}/drafts/${target.draftId}.json`);
      const rejection = draftRejection(stored, value);
      if (rejection) return text(412, `content: ${rejection}`);
    }
    const res = await binding.fetch(new Request(objectUrl, { method: 'PUT', body }));
    if (!res.ok) return text(500, `content: write failed (${res.status})`);
    return json({ written: rel });
  }

  if (request.method === 'DELETE') {
    if (target.kind === 'version') {
      // versions are immutable publish history — only the whole entity may go
      return text(409, 'content: versions are immutable');
    }
    if (target.kind !== 'entity' && target.kind !== 'draft') return text(400, 'bad content path');
    const res = await binding.fetch(new Request(objectUrl, { method: 'DELETE' }));
    if (!res.ok && res.status !== 404) return text(500, `content: delete failed (${res.status})`);
    return json({ deleted: rel });
  }

  return text(405, 'method not allowed');
}

/**
 * Source keys under a prefix — an honest S3 `list` of the `content` store: walks the binding
 * tree, keys like `pages/<name>/versions/1.json` plus `config.json`. Size and ETag come from
 * `content-length`/`last-modified` (the `disk` service provides nothing else).
 */
export async function listContentKeys(env: IContentEnv, prefix: string): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const out: { Key: string; Size: number; ETag: string }[] = [];
  const headOf = (res: Response) => `"${res.headers.get('last-modified') ?? ''}-${res.headers.get('content-length') ?? ''}"`;
  const walk = async (binding: IFetcher, coll: string, rel: string): Promise<void> => {
    const res = await binding.fetch(`http://content/${rel}`);
    if (!res.ok) return;
    const entries = (await res.json().catch(() => null)) as { name: string; type: string }[] | null;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const child = `${rel}${entry.name}`;
      if (entry.type === 'directory') {
        await walk(binding, coll, `${child}/`);
        continue;
      }
      const key = `${coll}/${child}`;
      if (!key.startsWith(prefix)) continue;
      const head = await binding.fetch(`http://content/${child}`);
      out.push({ Key: key, Size: Number(head.headers.get('content-length') ?? 0), ETag: headOf(head) });
      await head.arrayBuffer();
    }
  };
  for (const coll of ['pages', 'prefabs'] as const) {
    const binding = bindingFor(env, coll);
    // skip foreign collections: the prefix is either inside this one or lists the root
    if (binding && (`${coll}/`.startsWith(prefix) || prefix.startsWith(`${coll}/`))) {
      await walk(binding, coll, '');
    }
  }
  // the derived prefix `pages/published/`: in prod, publishing puts REAL marker keys here; dev
  // owns the metas and synthesizes the same listing. A revision is immutable, so the key itself
  // is a valid ETag.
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
    if (res.ok) out.push({ Key: 'config.json', Size: Number(res.headers.get('content-length') ?? 0), ETag: headOf(res) });
    await res.arrayBuffer();
  }
  return out.sort((a, b) => a.Key.localeCompare(b.Key));
}

/**
 * Serves the content surface; `null` — not our path (let it continue down the worker's chain).
 */
export async function handleContent(request: Request, url: URL, env: IContentEnv, path = devPathOf(url)): Promise<Response | null> {
  if (path === null) return text(400, 'bad request path');
  const p = path;

  // listing of published pages + documents of published revisions
  if (p === `/__mosetta__/${PUBLISHED_PREFIX}`) {
    const keys = await publishedKeys(env);
    const body = JSON.stringify(keys);
    const etag = `"${keys.length}-${body.length}-${body.split('~')[1] ?? ''}"`;
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
    }
    return new Response(body, { headers: { ...JSON_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' } });
  }
  const publishedDoc = /^\/__mosetta__\/pages\/([a-z][A-Za-z0-9]*)\/([1-9][0-9]*)\.json$/.exec(p);
  if (publishedDoc) {
    const [, name, rev] = publishedDoc;
    const meta = await readMeta(env, 'pages', name);
    if (!IMMUTABLE.has(statusOf(meta, Number(rev)) ?? '')) return text(404, 'content: revision is not published');
    const res = await env.PAGES!.fetch(`http://content/${name}/versions/${rev}.json`);
    if (!res.ok) return text(404, 'content: not found');
    return new Response(res.body, {
      headers: { ...JSON_HEADERS, 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
  }

  if (!p.startsWith(CONTENT_PREFIX)) return null;
  return contentObject(request, p.slice(CONTENT_PREFIX.length), env);
}
