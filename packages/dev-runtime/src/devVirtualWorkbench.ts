// Virtual locked `/workbench` synthesis and content/manifest augmentation for dev runtimes.
import type { IContentMeta, IContentMutationTarget } from '@mosetta/content';
import { contentBlobDigest, MANIFEST_PATH, sortManifestRoutes } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestRoute } from '@mosetta/content/manifest';
import { PUBLISHED_PREFIX, publishedKey, versionPath } from '@mosetta/content/paths';
import { ROOTS_PATH, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { parseStoreIndex, STORE_INDEX_KEY } from '@mosetta/core/catalog';
import { WorkbenchScaffold } from '@mosetta/scaffold/workbench';
import { contentObject, handleContent, listContentKeys } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import type { IDevContentEnv } from './devContentProject';
import type { IFetcher } from './diskFetcher';

export interface IVirtualWorkbench {
  readonly meta: IContentMeta;
  readonly doc: Record<string, unknown>;
  readonly editorVersion: string;
  readonly pattern: string;
  readonly metaJson: string;
  readonly docJson: string;
}

export const VIRTUAL_WORKBENCH_TARGET: IContentMutationTarget = Object.freeze({
  resourceId: 'virtual-workbench',
  incarnation: 'virtual-workbench',
  accessVersion: 1,
});

const VIRTUAL_WORKBENCH_META_KEY = 'pages/workbench/page.json';
const VIRTUAL_WORKBENCH_DOC_KEY = 'pages/workbench/versions/1.json';
const VIRTUAL_WORKBENCH_PUBLIC_DOC_PATH = '/__mosetta__/pages/workbench/1.json';
const CONTENT_PUBLIC_PREFIX = '/__mosetta__/';
const CONTENT_PRIVATE_PREFIX = '/__mosetta__/content/';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
const DEV_CONTENT_PROFILE_VALUE = 'managed-local-v1';

const virtualWorkbenchCache = new WeakMap<IFetcher, { readonly raw: string; readonly value: IVirtualWorkbench | null }>();

async function hasUserOwnedWorkbench(pages: IFetcher | undefined): Promise<boolean> {
  if (!pages) return false;
  try {
    const existing = await pages.fetch('http://pages/workbench/page.json');
    const exists = existing.status === 200;
    await existing.body?.cancel();
    return exists;
  } catch {
    // fallback: proceed to catalog detection if checking pages fails transiently.
    return false;
  }
}

function virtualWorkbenchForVersion(editorVersion: string): IVirtualWorkbench {
  const scaffold = new WorkbenchScaffold();
  const page = scaffold.buildPageDeclaration(editorVersion);
  const meta = scaffold.buildPageMeta(page.locked) as unknown as IContentMeta;
  const doc = page.document;
  const pattern = typeof doc.pattern === 'string' ? doc.pattern : '/workbench/{...rest}';
  return {
    meta,
    doc,
    editorVersion,
    pattern,
    metaJson: JSON.stringify(meta),
    docJson: JSON.stringify(doc),
  };
}

function parseVirtualWorkbench(raw: string): IVirtualWorkbench | null {
  try {
    const parsed = parseStoreIndex(JSON.parse(raw));
    const editorVersion = parsed?.palettes['@mosetta/editor']?.latest ?? null;
    return editorVersion ? virtualWorkbenchForVersion(editorVersion) : null;
  } catch {
    // fallback: malformed index.json disables virtual workbench synthesis.
    return null;
  }
}

/**
 * Detects whether a virtual locked `/workbench` page should be synthesized for this dev runtime.
 * Returns `null` if the user already owns `pages/workbench/page.json` on disk (e.g. via eject),
 * or if `@mosetta/editor` is not present in `current/public/index.json` or the local site twin cache.
 */
export async function detectVirtualWorkbench(env: IDevContentEnv): Promise<IVirtualWorkbench | null> {
  if (await hasUserOwnedWorkbench(env.PAGES)) return null;
  if (env.FILES) {
    try {
      const res = await env.FILES.fetch(`http://files/current/public/${STORE_INDEX_KEY}`);
      if (res.ok) {
        const raw = await res.text();
        const cached = virtualWorkbenchCache.get(env.FILES);
        const value = cached && cached.raw === raw ? cached.value : parseVirtualWorkbench(raw);
        if (!cached || cached.raw !== raw) virtualWorkbenchCache.set(env.FILES, { raw, value });
        if (value) return value;
      } else {
        await res.body?.cancel();
      }
    } catch {
      // fallback: unavailable files binding checks twin editor fallback below.
    }
  }
  const twinEditor = env.DEV_TWIN?.editorVersion() ?? null;
  return twinEditor ? virtualWorkbenchForVersion(twinEditor) : null;
}

export async function augmentManifestWithVirtualWorkbench(
  contentEnv: IContentEnv,
  vw: IVirtualWorkbench,
): Promise<{ readonly body: string; readonly etag: string }> {
  const baseRes = await contentObject(new Request(`http://content/${MANIFEST_PATH}`), MANIFEST_PATH, contentEnv);
  const manifest = (await baseRes.json()) as ISiteManifest;
  if (manifest.routes.some((route) => route.name === 'workbench')) {
    const body = JSON.stringify(manifest);
    return { body, etag: `"${manifest.generation.slice(0, 16)}"` };
  }
  const workbenchRoute: ISiteManifestRoute = {
    pattern: vw.pattern,
    name: 'workbench',
    rev: 1,
    blob: versionPath('pages', 'workbench', 1),
  };
  const routes = sortManifestRoutes([...manifest.routes, workbenchRoute]);
  const roots = withRootsEntry(manifest.roots, 'pages', 'workbench', rootsEntryOf('pages', vw.doc));
  const generation = contentBlobDigest(JSON.stringify({
    config: manifest.config,
    icon: manifest.icon,
    routes,
    prefabs: manifest.prefabs,
    roots,
  }));
  const augmented: ISiteManifest = { ...manifest, routes, roots, generation };
  return { body: JSON.stringify(augmented), etag: `"${generation.slice(0, 16)}"` };
}

export async function listS3ContentWithVirtualWorkbench(
  env: IDevContentEnv,
  contentEnv: IContentEnv,
  prefix: string,
): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const keys = await listContentKeys(env, prefix);
  const vw = await detectVirtualWorkbench(env);
  if (!vw) return keys;
  if (PUBLISHED_PREFIX.startsWith(prefix) || prefix.startsWith(PUBLISHED_PREFIX)) {
    const vKey = PUBLISHED_PREFIX + publishedKey({ pattern: vw.pattern, name: 'workbench', rev: 1 });
    if (vKey.startsWith(prefix) && !keys.some((k) => k.Key === vKey)) {
      keys.push({ Key: vKey, Size: 0, ETag: `"${vKey}"` });
    }
  }
  if (MANIFEST_PATH.startsWith(prefix)) {
    const augmented = await augmentManifestWithVirtualWorkbench(contentEnv, vw);
    const manifestEntry = {
      Key: MANIFEST_PATH,
      Size: new TextEncoder().encode(augmented.body).byteLength,
      ETag: augmented.etag,
    };
    const idx = keys.findIndex((k) => k.Key === MANIFEST_PATH);
    if (idx >= 0) keys[idx] = manifestEntry;
    else keys.push(manifestEntry);
  }
  return keys.sort((a, b) => a.Key.localeCompare(b.Key));
}

function conditionalJsonResponse(request: Request, body: string, etag: string): Response {
  const headers = { ...CORS, 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': 'no-cache' };
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { headers });
}

export async function serveVirtualWorkbenchObject(
  request: Request,
  options: { readonly env: IDevContentEnv; readonly contentEnv: IContentEnv; readonly keyPart: string },
): Promise<Response | null> {
  const { env, contentEnv, keyPart } = options;
  if (request.method !== 'GET') return null;
  const isTarget = keyPart === VIRTUAL_WORKBENCH_META_KEY
    || keyPart === VIRTUAL_WORKBENCH_DOC_KEY
    || keyPart === MANIFEST_PATH
    || keyPart === ROOTS_PATH;
  if (!isTarget) return null;
  const vw = await detectVirtualWorkbench(env);
  if (!vw) return null;

  if (keyPart === MANIFEST_PATH) {
    const { body, etag } = await augmentManifestWithVirtualWorkbench(contentEnv, vw);
    return conditionalJsonResponse(request, body, etag);
  }
  if (keyPart === ROOTS_PATH) {
    const baseRes = await contentObject(new Request(`http://content/${ROOTS_PATH}`), ROOTS_PATH, contentEnv);
    const baseRoots = (await baseRes.json()) as IBlueprintManifest;
    const roots = withRootsEntry(baseRoots, 'pages', 'workbench', rootsEntryOf('pages', vw.doc));
    return new Response(JSON.stringify(roots), {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }
  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE_VALUE) return null;
  const body = keyPart === VIRTUAL_WORKBENCH_META_KEY ? vw.metaJson : vw.docJson;
  return conditionalJsonResponse(request, body, `"${contentBlobDigest(body).slice(0, 16)}"`);
}

export async function handleVirtualPublicContent(
  request: Request,
  options: { readonly env: IDevContentEnv; readonly contentEnv: IContentEnv; readonly reqPath: string },
): Promise<Response | null> {
  const { env, contentEnv, reqPath } = options;
  if (request.method !== 'GET') return null;
  if (reqPath === VIRTUAL_WORKBENCH_PUBLIC_DOC_PATH) {
    const vw = await detectVirtualWorkbench(env);
    if (!vw) return null;
    return new Response(vw.docJson, {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
  }
  if (reqPath === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE_VALUE) {
    const vw = await detectVirtualWorkbench(env);
    if (!vw) return null;
    const baseRes = await handleContent(new Request(request.url, { method: 'GET' }), new URL(request.url), contentEnv, reqPath);
    const baseKeys = baseRes?.ok ? ((await baseRes.json()) as string[]) : [];
    const virtualKey = publishedKey({ pattern: vw.pattern, name: 'workbench', rev: 1 });
    const keys = baseKeys.includes(virtualKey) ? baseKeys : [...baseKeys, virtualKey].sort();
    const body = JSON.stringify(keys);
    return conditionalJsonResponse(request, body, `"${contentBlobDigest(body).slice(0, 16)}"`);
  }
  if (reqPath.startsWith(CONTENT_PRIVATE_PREFIX)) {
    return serveVirtualWorkbenchObject(request, { env, contentEnv, keyPart: reqPath.slice(CONTENT_PRIVATE_PREFIX.length) });
  }
  return null;
}
