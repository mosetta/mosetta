import { parseContentPath, metaRejection, draftRejection, statusOf, IMMUTABLE } from '@mosetta/content/policy';
import type { TContentTarget } from '@mosetta/content/policy';
import { GONE_PREFIX, PUBLISHED_PREFIX } from '@mosetta/content/paths';
import { ROOTS_PATH } from '@mosetta/content/roots';
import { MANIFEST_PATH } from '@mosetta/content/manifest';
import { Errors } from '@mosetta/core';
import {
  bindingFor,
  CORS,
  derivedRoots,
  devJson,
  devText,
  entityNames,
  JSON_HEADERS,
  listContentKeys,
  publishedKeys,
  readJson,
  readMeta,
  synthesizeManifest,
} from './devContentManifest';
import type { IContentEnv, IFetcher } from './devContentManifest';

export { listContentKeys };
export type { IContentEnv };

const CONTENT_PREFIX = '/__mosetta__/content/';
const MANAGED_ICON_RE = /^icons\/[a-f0-9]{12}\.json$/;
const PUBLISHED_DOC_RE = /^\/__mosetta__\/pages\/([a-z][A-Za-z0-9]*)\/([1-9][0-9]*)\.json$/;

/** One URL-path read for both authorization and dispatch; downstream must not decode it again. */
export function devPathOf(url: URL): string | null {
  try {
    const path = decodeURIComponent(url.pathname);
    // eslint-disable-next-line no-control-regex
    if (/[\\\u0000-\u001f\u007f]/.test(path) || path.split('/').some((segment) => segment === '.' || segment === '..')) return null;
    return path;
  } catch {
    // safe: malformed percent-encoding is rejected as a bad request path
    return null;
  }
}

async function handleManifestRequest(request: Request, rel: string, env: IContentEnv): Promise<Response> {
  if (request.method === 'PUT' || request.method === 'DELETE') return devJson({ derived: rel });
  if (request.method !== 'GET') return devText(405, 'method not allowed');
  const { body, etag } = await synthesizeManifest(env);
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
  }
  return new Response(body, { headers: { ...JSON_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' } });
}

async function handleDerivedPath(request: Request, rel: string, env: IContentEnv): Promise<Response | null> {
  const mutating = request.method === 'PUT' || request.method === 'DELETE';
  if (rel.startsWith(PUBLISHED_PREFIX)) {
    return mutating ? devJson({ derived: rel }) : devText(404, 'content: markers are derived from the metas here');
  }
  if (rel === ROOTS_PATH) {
    return mutating ? devJson({ derived: rel }) : devJson(await derivedRoots(env));
  }
  if (rel.startsWith(GONE_PREFIX)) {
    return mutating ? devJson({ ignored: rel }) : devText(404, 'content: gone markers are not kept in dev');
  }
  return null;
}

async function handleSpecialContentPath(request: Request, rel: string, env: IContentEnv): Promise<Response | null> {
  if (rel === MANIFEST_PATH) return handleManifestRequest(request, rel, env);
  if (rel === 'config.json') {
    if (request.method !== 'GET') return devText(405, 'config.json is read-only');
    const res = await env.APP?.fetch('http://app/config.json');
    return res?.ok ? new Response(res.body, { headers: JSON_HEADERS }) : devText(404, 'no app config');
  }
  const derived = await handleDerivedPath(request, rel, env);
  if (derived) return derived;
  if (env.managedRead && (rel === 'icon.json' || rel === 'generation.json' || MANAGED_ICON_RE.test(rel))) {
    return request.method === 'GET' ? env.managedRead(request, rel) : devText(403, 'Use typed site icon commands');
  }
  return null;
}

async function handleContentGet(
  request: Request,
  ctx: { readonly target: TContentTarget; readonly rel: string; readonly objectUrl: string; readonly binding: IFetcher; readonly env: IContentEnv },
): Promise<Response> {
  if (ctx.target.kind === 'list') return devJson(await entityNames(ctx.env, ctx.target.collection));
  if (ctx.target.kind === 'draftList') {
    const res = await ctx.binding.fetch(`http://content/${ctx.target.name}/drafts/`);
    if (!res.ok) return devJson([]);
    const entries = (await res.json().catch(() => null)) as { name: string; type: string }[] | null;
    const ids = (Array.isArray(entries) ? entries : [])
      .filter((e) => e.type !== 'directory' && e.name.endsWith('.json'))
      .map((e) => e.name.slice(0, -'.json'.length))
      .sort();
    return devJson(ids);
  }
  if (ctx.env.managedRead) {
    const managed = await ctx.env.managedRead(request, ctx.rel);
    return new Response(managed.body, {
      status: managed.status,
      headers: { ...JSON_HEADERS, ...Object.fromEntries(managed.headers), 'Access-Control-Expose-Headers': 'etag,x-mosetta-resource-target' },
    });
  }
  const res = await ctx.binding.fetch(ctx.objectUrl);
  if (!res.ok) return devText(404, 'content: not found');
  return new Response(res.body, { headers: JSON_HEADERS });
}

async function handleContentPut(
  request: Request,
  ctx: { readonly target: TContentTarget; readonly rel: string; readonly objectUrl: string; readonly binding: IFetcher; readonly env: IContentEnv },
): Promise<Response> {
  if (ctx.target.kind !== 'meta' && ctx.target.kind !== 'version' && ctx.target.kind !== 'draft') {
    return devText(400, 'bad content path');
  }
  const body = await request.text();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (caught) {
    return devText(400, `invalid content: ${Errors.toError(caught).message}`);
  }
  const meta = await readMeta(ctx.env, ctx.target.collection, ctx.target.name);
  if (ctx.target.kind === 'meta') {
    const rejection = metaRejection(meta, value);
    if (rejection) return devText(409, `content: ${rejection}`);
  } else if (ctx.target.kind === 'version') {
    const status = statusOf(meta, ctx.target.rev);
    if (IMMUTABLE.has(status ?? '')) {
      return devText(409, `content: revision ${ctx.target.rev} is ${status} (immutable)`);
    }
  } else {
    if (!meta) return devText(404, `content: ${ctx.target.collection}/${ctx.target.name} does not exist`);
    const stored = await readJson<unknown>(ctx.binding, `${ctx.target.name}/drafts/${ctx.target.draftId}.json`);
    const rejection = draftRejection(stored, value);
    if (rejection) return devText(412, `content: ${rejection}`);
  }
  const res = await ctx.binding.fetch(new Request(ctx.objectUrl, { method: 'PUT', body }));
  if (!res.ok) return devText(500, `content: write failed (${res.status})`);
  return devJson({ written: ctx.rel });
}

async function handleContentDelete(
  ctx: { readonly target: TContentTarget; readonly rel: string; readonly objectUrl: string; readonly binding: IFetcher },
): Promise<Response> {
  if (ctx.target.kind === 'version') return devText(409, 'content: versions are immutable');
  if (ctx.target.kind !== 'entity' && ctx.target.kind !== 'draft') return devText(400, 'bad content path');
  const res = await ctx.binding.fetch(new Request(ctx.objectUrl, { method: 'DELETE' }));
  if (!res.ok && res.status !== 404) return devText(500, `content: delete failed (${res.status})`);
  return devJson({ deleted: ctx.rel });
}

/**
 * A single object of the `content` store: GET/PUT/DELETE with the revision policy.
 * Shared across `/__mosetta__/content/<rel>` and `/__mosetta_s3__/content/<rel>`.
 */
export async function contentObject(request: Request, rel: string, env: IContentEnv): Promise<Response> {
  const special = await handleSpecialContentPath(request, rel, env);
  if (special) return special;
  const target = parseContentPath(rel);
  if (!target) return devText(400, 'bad content path');
  const binding = bindingFor(env, target.collection);
  if (!binding) return devText(501, 'content channel not configured');
  const objectUrl = `http://content/${rel.slice(target.collection.length + 1)}`;
  const ctx = { target, rel, objectUrl, binding, env };
  if (request.method === 'GET') return handleContentGet(request, ctx);
  if (request.method === 'PUT') return handleContentPut(request, ctx);
  if (request.method === 'DELETE') return handleContentDelete(ctx);
  return devText(405, 'method not allowed');
}

/**
 * Serves the content surface; `null` — not our path (let it continue down the worker's chain).
 */
export async function handleContent(
  ...args: [request: Request, url: URL, env: IContentEnv, path?: string | null]
): Promise<Response | null> {
  const [request, url, env, path = devPathOf(url)] = args;
  if (path === null) return devText(400, 'bad request path');
  if (path === `/__mosetta__/${PUBLISHED_PREFIX}`) {
    const keys = await publishedKeys(env);
    const body = JSON.stringify(keys);
    const etag = `"${keys.length}-${body.length}-${body.split('~')[1] ?? ''}"`;
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
    }
    return new Response(body, { headers: { ...JSON_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' } });
  }
  const publishedDoc = PUBLISHED_DOC_RE.exec(path);
  if (publishedDoc) {
    const [, name, rev] = publishedDoc;
    const meta = await readMeta(env, 'pages', name);
    if (!IMMUTABLE.has(statusOf(meta, Number(rev)) ?? '')) return devText(404, 'content: revision is not published');
    const res = await env.PAGES!.fetch(`http://content/${name}/versions/${rev}.json`);
    if (!res.ok) return devText(404, 'content: not found');
    return new Response(res.body, { headers: { ...JSON_HEADERS, 'Cache-Control': 'public, max-age=31536000, immutable' } });
  }
  if (!path.startsWith(CONTENT_PREFIX)) return null;
  return contentObject(request, path.slice(CONTENT_PREFIX.length), env);
}
