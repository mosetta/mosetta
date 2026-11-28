// Pure-JS Node 22+/24 single-port dev server with 100% functional parity with `devWorker.ts`.
// Zero `cloudflare:workers`, zero `DurableObject`, zero `WorkerEntrypoint`, zero `workerd`.
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { PROJECT_MEMORY_PATH } from '@mosetta/content';
import { echoTranslator, handleTranslate, TRANSLATE_PATH } from '@mosetta/content/i18n';
import { contentBlobDigest, MANIFEST_PATH, sortManifestRoutes } from '@mosetta/content/manifest';
import type { ISiteManifest, ISiteManifestRoute } from '@mosetta/content/manifest';
import { MEDIA_PREFIX } from '@mosetta/content/media';
import { PUBLISHED_PREFIX, publishedKey, versionPath } from '@mosetta/content/paths';
import { PREVIEW_OPEN_PATH, previewOpenTarget } from '@mosetta/content/preview';
import { ROOTS_PATH, rootsEntryOf, withRootsEntry } from '@mosetta/content/roots';
import type { IBlueprintManifest } from '@mosetta/content/roots';
import { ScaffoldConflictError, scaffoldTile, validateBrandName, validateTileName, writeScaffoldFiles } from '@mosetta/scaffold';
import { ProjectAccess } from '@mosetta/server-action/access';
import { BLOCK_GIVEN_HEADER, DRAFT_ACCESS_HEADER, IDENTITY_HEADER, SERVICE_CALL_HEADER } from '@mosetta/server-action/core';
import { databaseThrough } from '@mosetta/server/database';
import { contentObject, devPathOf, handleContent, listContentKeys } from '@mosetta/server/devContent';
import type { IContentEnv } from '@mosetta/server/devContent';
import { FactoryGate } from '@mosetta/server/factoryGate';
import type { IFactoryTelemetry } from '@mosetta/server/factoryGate';
import { RequestTrace, TRACE_ID_HEADER, isValidAttrKey, newTraceId, normalizeEvent } from '@mosetta/telemetry';
import type { ITelemetryAttrFilter, TTelemetryKind, TTelemetryLevel, TTelemetryStage } from '@mosetta/telemetry';
import { TelemetryIngestService } from '@mosetta/telemetry/ingest';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { TelemetryQueryError, evaluateFilter, extractFilterPart, parseTelemetryQuery } from '@mosetta/telemetry/query';
import { buildProjectTelemetryCatalog, validateEventAttrs } from '@mosetta/telemetry/schema';
import type { IDescriptorWithTelemetry, IProjectTelemetryCatalog } from '@mosetta/telemetry/schema';
import { dailyVisitorHash, signIngestToken } from '@mosetta/telemetry/token';
import { handleMediaUpload, MEDIA_COMPLETE_PATH, MEDIA_UPLOAD_PATH } from '@mosetta/server/mediaUpload';
import { grantThrough } from '@mosetta/server/storeCapability';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { createStoreCapability } from '@mosetta/server/storeGrant';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IRenderEnv, IWorkerCode, IWorkerLoader } from '@mosetta/server/types';
import { connectorsFromSingleOrigin, parseStoreConnectors, verifyPresigned, verifyRequest } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import {
  detectVirtualWorkbench,
  DEV_CONTENT_PROFILE,
  DEV_INFO_PATH,
  DEV_TILES_PATH,
  devContentCallbackRequest,
  devContentContext,
  devContentExecution,
  devContentFailure,
  DevContentProject,
  devManagedList,
  devManagedRead,
  devPublicPublished,
  handleDevContentBootstrap,
  handleDevContentCommands,
  handleDevContentInfo,
  handleDevSiteIcon,
  hasDevSessionCookie,
  verifyDevContentPrincipal,
} from './devContent';
import type { IDevContentCallbackProps, IDevContentEnv, IDevContentPrincipal, IVirtualWorkbench } from './devContent';
import { DEV_MEMORY_REVOKE_PATH, handleDevProjectMemory } from './devMemory';
import { createDevSecretsFactory, devSecretsThrough } from './devSecrets';
import type { IDevSecretsEnv } from './devSecrets';
import { createDevStoreReadFactory, devPreviewReadsThrough, devStoreReadsThrough } from './devStoreReads';
import { createDiskFetcher } from './diskFetcher';
import type { IFetcher } from './diskFetcher';
import { NodeWorkerLoader } from './isolateLoader';
import type { INodeWorkerLoaderOptions } from './isolateLoader';
import {
  IntersectionLimitError,
  isBlockedInternalUrl,
  resolveIntersectionLimits,
} from './limits';
import type { IIntersectionLimits } from './limits';
import { createMemoryBuildStore } from './memoryBuildStore';
import type { IMemoryBuildStore } from './memoryBuildStore';
import { createMemoryFetcher, createPrefixedMemoryFetcher, toMemoryFileMap } from './memoryFetcher';
import type { TMemoryFileInit } from './memoryFetcher';
import { NodeProjectDatabase, openNodeSqlStorage } from './nodeSqlStorage';

/** The one project a dev host serves — its database's name in `.mosetta/database/`. */
const DEV_PROJECT = 'dev';

const PING_PATH = '/__mosetta_ping__';
const S3_PREFIX = '/__mosetta_s3__/';
const CONTENT_PUBLIC_PREFIX = '/__mosetta__/';
const CONTENT_PRIVATE_PREFIX = '/__mosetta__/content/';
const RELOAD_PATH = '/__mosetta__/reload';
const TELEMETRY_PATH = '/__mosetta__/telemetry';
const TELEMETRY_BEACON_PATH = '/__mosetta__/t';
const STATUS_PATH = '/__mosetta_dev__/status.json';
const PROVIDERS_PATH = '/__mosetta__/providers';
const PRIVATE_PREFIX = '/private/';
const VIRTUAL_WORKBENCH_META_KEY = 'pages/workbench/page.json';
const VIRTUAL_WORKBENCH_DOC_KEY = 'pages/workbench/versions/1.json';
const VIRTUAL_WORKBENCH_PUBLIC_DOC_PATH = '/__mosetta__/pages/workbench/1.json';
const DEV_TILES_MAX_BYTES = 64 * 1024;
const CODE_BUCKETS: Record<string, string> = { 'public-code': 'public', 'private-code': 'private' };
const LOCK_TIMEOUT_MS = 5000;
const LOCK_POLL_MS = 40;
const RELOAD_POLL_MS = 200;
const CURRENT = 'current';

const CTYPES: Record<string, string> = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
};

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  webm: 'video/webm',
};

const ctypeOf = (key: string) => CTYPES[key.slice(key.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
const DEV_CALLER = JSON.stringify({
  id: 'developer',
  via: 'dev',
  login: 'developer',
  may: [{ projectId: 'dev', permission: '*', scopeId: 'common' }],
});

export interface IDevEnv extends IRenderEnv, IContentEnv, IDevContentEnv, IDevSecretsEnv {
  readonly FILES?: IFetcher;
  readonly BUILD_STORE?: IMemoryBuildStore;
  readonly PROVIDERS?: string;
  readonly MEDIA?: IFetcher;
}

export const DEFAULT_DEV_RUNTIME_ORIGIN = 'http://dev.mosetta.local';

export interface IDevContentProfileConfig {
  readonly root: string;
  readonly bootstrap: string;
  readonly expiresAtMs: number;
  readonly stateDir: string;
}

export interface IDevRuntimeOptions {
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly staticDir?: string;
  readonly buildStore?: IMemoryBuildStore;
  readonly appRoot: string;
  readonly contentRoot?: string;
  readonly databaseDir?: string;
  readonly providersJson?: string;
  readonly contentProfile?: IDevContentProfileConfig | null;
  readonly loader?: IWorkerLoader;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly log?: (line: string) => void;
}

export interface IDevRuntimeHandle {
  readonly origin: string;
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export interface IMemoryDevRuntimeOptions {
  readonly files?: TMemoryFileInit;
  readonly buildStore?: IMemoryBuildStore;
  readonly content?: TMemoryFileInit;
  readonly appRoot?: string;
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly providersJson?: string;
  readonly contentProfile?: (Omit<IDevContentProfileConfig, 'stateDir'> & { readonly stateDir?: string }) | null;
  readonly loader?: IWorkerLoader;
  readonly loaderOptions?: Omit<INodeWorkerLoaderOptions, 'limits'>;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly maxWarmIsolates?: number;
  readonly log?: (line: string) => void;
}

export interface IMemoryDevRuntimeHandle extends IDevRuntimeHandle {
  readonly buildStore: IMemoryBuildStore;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly content: Map<string, Uint8Array>;
}

export interface IDevServerOptions extends Omit<IDevRuntimeOptions, 'origin' | 'loader'> {
  readonly port: number;
  readonly host?: string;
  readonly loader: IWorkerLoader;
}

export interface IDevServerHandle {
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

interface IDevKey {
  readonly secret: string;
  readonly write: boolean;
}

interface IParsedRegistry {
  readonly raw: string;
  readonly providers: IStoreConnector[];
  readonly keys: Map<string, IDevKey>;
}

interface IDevTelemetryState {
  readonly store: MemoryTelemetryStore;
  readonly ingest: TelemetryIngestService;
  readonly secret: string;
}

interface IDevRuntimeState {
  worker: FactoryGate | null;
  registry: IParsedRegistry | null;
  localFetch: typeof fetch;
  ctx?: IHostContext;
  shutdownSignal?: AbortSignal;
  dispatch?: (request: Request) => Promise<Response>;
  telemetry?: IDevTelemetryState;
}

const runtimeStates = new WeakMap<IDevEnv, IDevRuntimeState>();

function parseRegistry(raw: string): IParsedRegistry {
  let value: unknown = null;
  try {
    value = raw ? JSON.parse(raw) : null;
  } catch {
    // Malformed env — treat as no registry.
  }
  const providers = parseStoreConnectors(value);
  const keys = new Map<string, IDevKey>();
  for (const p of providers) {
    const { connector } = p;
    if (connector.transport !== 's3' || !connector.credentials) continue;
    try {
      if (new URL(connector.endpoint).pathname !== S3_PREFIX) continue;
    } catch {
      continue;
    }
    keys.set(connector.credentials.accessKeyId, {
      secret: connector.credentials.secretAccessKey,
      write: p.intent === 'read-write',
    });
  }
  return { raw, providers, keys };
}

function registryOf(env: IDevEnv, state: IDevRuntimeState): IParsedRegistry {
  const raw = env.PROVIDERS ?? '';
  if (state.registry?.raw === raw) return state.registry;
  state.registry = parseRegistry(raw);
  return state.registry;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const isLoopback = (url: URL) => LOOPBACK_HOSTS.has(url.hostname);
const isWriteMethod = (method: string) => method === 'PUT' || method === 'DELETE' || method === 'POST';

function requiredAccess(request: Request, url: URL, path: string): 'read' | 'write' | null {
  if (path.startsWith(S3_PREFIX)) {
    const bucket = path.slice(S3_PREFIX.length).split('/')[0];
    if (bucket !== 'content' && bucket !== 'private-code') return isWriteMethod(request.method) ? 'write' : null;
    return isWriteMethod(request.method) ? 'write' : 'read';
  }
  if (path.startsWith(PRIVATE_PREFIX)) {
    if (path.endsWith('.map') && isLoopback(url)) return null;
    return 'read';
  }
  if (path.startsWith(CONTENT_PRIVATE_PREFIX)) return isWriteMethod(request.method) ? 'write' : 'read';
  if (path === STATUS_PATH) return isLoopback(url) ? null : 'read';
  return null;
}

async function authorize(
  request: Request,
  url: URL,
  env: IDevEnv,
  state: IDevRuntimeState,
  path: string,
): Promise<Response | null> {
  const access = requiredAccess(request, url, path);
  if (!access) return null;
  const { keys } = registryOf(env, state);
  if (keys.size === 0) return null;
  const lookup = (id: string) => keys.get(id)?.secret ?? null;
  const verified = url.searchParams.has('X-Amz-Signature')
    ? await verifyPresigned(request, lookup)
    : await verifyRequest(request, lookup);
  const key = verified ? keys.get(verified.accessKeyId) : null;
  if (!key || (access === 'write' && !key.write)) {
    return new Response('signature required (dev is closed by default)', { status: 403, headers: CORS });
  }
  return null;
}

function rawContentWrite(request: Request, path: string): boolean {
  return isWriteMethod(request.method)
    && (path.startsWith(CONTENT_PRIVATE_PREFIX) || path === S3_PREFIX + 'content' || path.startsWith(S3_PREFIX + 'content/'));
}

async function verifiedDevWrite(request: Request, url: URL, env: IDevEnv, state: IDevRuntimeState): Promise<boolean> {
  const { keys } = registryOf(env, state);
  if (!keys.size) return false;
  const lookup = (id: string) => keys.get(id)?.secret ?? null;
  const verified = url.searchParams.has('X-Amz-Signature')
    ? await verifyPresigned(request, lookup)
    : await verifyRequest(request, lookup);
  return Boolean(verified) && keys.get(verified!.accessKeyId)?.write === true;
}

function managedContentEnv(env: IDevEnv): IContentEnv {
  return env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE
    ? { ...env, managedRead: (request, key) => devManagedRead(request, env, key).catch(devContentFailure) }
    : env;
}

async function augmentManifestWithVirtualWorkbench(
  env: IDevEnv,
  vw: IVirtualWorkbench,
): Promise<{ readonly body: string; readonly etag: string }> {
  const baseRes = await contentObject(new Request(`http://content/${MANIFEST_PATH}`), MANIFEST_PATH, managedContentEnv(env));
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
  return {
    body: JSON.stringify(augmented),
    etag: `"${generation.slice(0, 16)}"`,
  };
}

async function listS3ContentWithVirtualWorkbench(
  env: IDevEnv,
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
    const augmented = await augmentManifestWithVirtualWorkbench(env, vw);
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

async function serveVirtualWorkbenchObject(request: Request, env: IDevEnv, keyPart: string): Promise<Response | null> {
  if (request.method !== 'GET') return null;
  if (
    keyPart !== VIRTUAL_WORKBENCH_META_KEY
    && keyPart !== VIRTUAL_WORKBENCH_DOC_KEY
    && keyPart !== MANIFEST_PATH
    && keyPart !== ROOTS_PATH
  ) {
    return null;
  }
  const vw = await detectVirtualWorkbench(env);
  if (!vw) return null;

  if (keyPart === MANIFEST_PATH) {
    const { body, etag } = await augmentManifestWithVirtualWorkbench(env, vw);
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
    }
    return new Response(body, {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': 'no-cache' },
    });
  }

  if (keyPart === ROOTS_PATH) {
    const baseRes = await contentObject(new Request(`http://content/${ROOTS_PATH}`), ROOTS_PATH, managedContentEnv(env));
    const baseRoots = (await baseRes.json()) as IBlueprintManifest;
    const roots = withRootsEntry(baseRoots, 'pages', 'workbench', rootsEntryOf('pages', vw.doc));
    return new Response(JSON.stringify(roots), {
      headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  // Under managed profile, let `contentObject` delegate to `devManagedRead` (which serves virtual
  // workbench with the authoritative `x-mosetta-resource-target` and ETag headers).
  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE) return null;

  const body = keyPart === VIRTUAL_WORKBENCH_META_KEY ? vw.metaJson : vw.docJson;
  const etag = `"${contentBlobDigest(body).slice(0, 16)}"`;
  if (request.headers.get('if-none-match') === etag) {
    return new Response(null, { status: 304, headers: { ...CORS, ETag: etag, 'Cache-Control': 'no-cache' } });
  }
  return new Response(body, {
    headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', ETag: etag, 'Cache-Control': 'no-cache' },
  });
}

async function handleVirtualPublicContent(request: Request, env: IDevEnv, reqPath: string): Promise<Response | null> {
  if (request.method !== 'GET') return null;
  if (reqPath === VIRTUAL_WORKBENCH_PUBLIC_DOC_PATH) {
    const vw = await detectVirtualWorkbench(env);
    if (!vw) return null;
    return new Response(vw.docJson, {
      headers: {
        ...CORS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  }
  if (reqPath === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) {
    const vw = await detectVirtualWorkbench(env);
    if (!vw) return null;
    const baseRes = await handleContent(new Request(request.url, { method: 'GET' }), new URL(request.url), managedContentEnv(env), reqPath);
    const baseKeys = baseRes?.ok ? ((await baseRes.json()) as string[]) : [];
    const virtualKey = publishedKey({ pattern: vw.pattern, name: 'workbench', rev: 1 });
    const keys = baseKeys.includes(virtualKey) ? baseKeys : [...baseKeys, virtualKey].sort();
    const body = JSON.stringify(keys);
    const etag = `"${contentBlobDigest(body).slice(0, 16)}"`;
    const headers = { ...CORS, ETag: etag, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
    if (request.headers.get('if-none-match') === etag) {
      return new Response(null, { status: 304, headers });
    }
    return new Response(body, { headers });
  }
  if (reqPath.startsWith(CONTENT_PRIVATE_PREFIX)) {
    return serveVirtualWorkbenchObject(request, env, reqPath.slice(CONTENT_PRIVATE_PREFIX.length));
  }
  return null;
}

function renderWorkbenchLoginGuideHtml(): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Mosetta Local Workbench</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0b0f17;
      color: #e2e8f0;
      font: 15px/1.6 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      padding: 1.5rem;
    }
    main {
      max-width: 34rem;
      width: 100%;
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 0.75rem;
      padding: 1.75rem 2rem;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    }
    h1 {
      margin: 0 0 0.75rem;
      font-size: 1.25rem;
      font-weight: 600;
      color: #f8fafc;
    }
    p { margin: 0 0 1rem; color: #cbd5e1; }
    ol { margin: 0; padding-left: 1.25rem; color: #94a3b8; }
    li { margin: 0.45rem 0; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.9em;
      background: #1e293b;
      color: #38bdf8;
      padding: 0.12rem 0.38rem;
      border-radius: 0.3rem;
    }
  </style>
</head>
<body>
  <main>
    <h1>Mosetta Local Workbench</h1>
    <p>Your local dev session is not signed in yet. Open the one-time developer login link printed in your <code>mosetta dev</code> terminal (or stored in <code>.mosetta/content-profile/developer-login.url</code>), or restart with <code>mosetta dev --open</code>.</p>
    <ol>
      <li>Click the developer login link printed in your <code>mosetta dev</code> output.</li>
      <li>Or copy it from <code>.mosetta/content-profile/developer-login.url</code>.</li>
      <li>Or restart the dev server with <code>mosetta dev --open</code> to sign in automatically.</li>
    </ol>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 401,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function readProjectBrand(appRoot: string): string {
  try {
    const raw = fs.readFileSync(path.join(appRoot, 'mosetta.json'), 'utf8');
    const parsed = JSON.parse(raw) as { brand?: unknown } | null;
    if (typeof parsed?.brand === 'string' && validateBrandName(parsed.brand).ok) {
      return parsed.brand;
    }
  } catch {
    // Missing or unreadable mosetta.json — fall back to default brand.
  }
  return 'app';
}

async function handleDevTiles(request: Request, url: URL, env: IDevEnv, reqPath: string): Promise<Response | null> {
  if (reqPath !== DEV_TILES_PATH) return null;
  const noStoreJson = (status: number, body: unknown) => Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store' },
  });
  if (request.method !== 'POST') {
    return noStoreJson(405, { error: { code: 'METHOD', message: 'Method not allowed.' } });
  }
  if (!isLoopback(url) || !env.DEV_APP_ROOT || env.DEV_CONTENT_PROFILE !== DEV_CONTENT_PROFILE) {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Local dev tile creation is not available.' } });
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Cross-origin request rejected.' } });
  }
  const tilePrincipal = await devContentContext(request, env, false);
  if (!tilePrincipal) {
    return noStoreJson(403, { error: { code: 'FORBIDDEN', message: 'Authenticated local developer session required.' } });
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Failed to read request body.' } });
  }
  if (new TextEncoder().encode(rawText).byteLength > DEV_TILES_MAX_BYTES) {
    return noStoreJson(413, { error: { code: 'TOO_LARGE', message: 'Request payload is too large.' } });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch {
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Request body must be valid JSON.' } });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Request body must be a JSON object.' } });
  }
  const body = parsed as Record<string, unknown>;
  const nameCheck = validateTileName(typeof body.name === 'string' ? body.name : '');
  if (!nameCheck.ok) {
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: nameCheck.error } });
  }
  for (const flag of ['ui', 'settings', 'server', 'styles'] as const) {
    if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
      return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: `Field "${flag}" must be a boolean.` } });
    }
  }
  if (body.description !== undefined && typeof body.description !== 'string') {
    return noStoreJson(400, { error: { code: 'INVALID_INPUT', message: 'Field "description" must be a string.' } });
  }

  const brand = readProjectBrand(env.DEV_APP_ROOT);
  let files: Map<string, string>;
  try {
    files = scaffoldTile({
      name: nameCheck.name,
      brand,
      ui: body.ui as boolean | undefined,
      settings: body.settings as boolean | undefined,
      server: body.server as boolean | undefined,
      styles: body.styles as boolean | undefined,
      description: body.description,
    });
  } catch (error) {
    return noStoreJson(400, {
      error: { code: 'INVALID_INPUT', message: error instanceof Error ? error.message : 'Invalid tile options.' },
    });
  }

  try {
    const result = writeScaffoldFiles(env.DEV_APP_ROOT, files, { overwrite: false });
    return noStoreJson(201, {
      ok: true,
      name: nameCheck.name,
      files: result.created,
      absolutePaths: result.absolutePaths,
    });
  } catch (error) {
    if (error instanceof ScaffoldConflictError) {
      return noStoreJson(409, {
        error: { code: 'ALREADY_EXISTS', message: error.message, existing: error.existing },
      });
    }
    return noStoreJson(500, {
      error: { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : 'Failed to write tile files.' },
    });
  }
}

const diskGet = (env: IDevEnv, filePath: string) => env.FILES!.fetch(`http://files/${filePath.split('/').map(encodeURIComponent).join('/')}`);

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitUnlocked(env: IDevEnv, signal?: AbortSignal): Promise<void> {
  if (env.BUILD_STORE) {
    if (!env.BUILD_STORE.isLocked() || signal?.aborted) return;
    await env.BUILD_STORE.waitUnlocked(signal, LOCK_TIMEOUT_MS);
    if (env.BUILD_STORE.isLocked() && !signal?.aborted) {
      console.warn('[mosetta dev] lock held longer than the timeout — serving the previous generation');
    }
    return;
  }
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (signal?.aborted) return;
    const res = await diskGet(env, 'lock');
    if (res.status === 404) return;
    await res.arrayBuffer();
    if (Date.now() >= deadline) {
      console.warn('[mosetta dev] lock held longer than the timeout — serving the previous generation');
      return;
    }
    await abortableDelay(LOCK_POLL_MS, signal);
  }
}

function keyFor(pathname: string): string | null {
  if (pathname.startsWith(PRIVATE_PREFIX)) return `private/${pathname.slice(PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PRIVATE_PREFIX)) return `content-private/${pathname.slice(CONTENT_PRIVATE_PREFIX.length)}`;
  if (pathname.startsWith(CONTENT_PUBLIC_PREFIX)) return `content-public/${pathname.slice(CONTENT_PUBLIC_PREFIX.length)}`;
  if (pathname.startsWith('/')) return `public/${pathname.slice(1)}`;
  return null;
}

async function serveObject(
  env: IDevEnv,
  key: string,
  request: Request,
  extraHeaders: Record<string, string> = {},
): Promise<Response | null> {
  const res = await diskGet(env, `${CURRENT}/${key}`);
  if (!res.ok) return null;
  if ((res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const etag = `"${res.headers.get('last-modified') ?? ''}-${res.headers.get('content-length') ?? ''}"`;
  const headers: Record<string, string> = {
    ...CORS,
    ...extraHeaders,
    'Content-Type': ctypeOf(key),
    ETag: etag,
  };
  if (request.headers.get('if-none-match') === etag) {
    await res.arrayBuffer();
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { headers });
}

async function listKeys(env: IDevEnv, prefix: string): Promise<{ Key: string; Size: number; ETag: string }[]> {
  const out: { Key: string; Size: number; ETag: string }[] = [];
  const walk = async (rel: string) => {
    const res = await diskGet(env, `${CURRENT}/${rel}`);
    if (!res.ok) return;
    const entries = (await res.json()) as { name: string; type: string }[];
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const child = `${rel}${entry.name}`;
      if (entry.type === 'directory') {
        await walk(`${child}/`);
      } else if (child.startsWith(prefix)) {
        const head = await diskGet(env, `${CURRENT}/${child}`);
        out.push({
          Key: child,
          Size: Number(head.headers.get('content-length') ?? 0),
          ETag: `"${head.headers.get('last-modified') ?? ''}-${head.headers.get('content-length') ?? ''}"`,
        });
        await head.arrayBuffer();
      }
    }
  };
  await walk(prefix.slice(0, prefix.lastIndexOf('/') + 1));
  return out.sort((a, b) => a.Key.localeCompare(b.Key));
}

async function serveMedia(env: IDevEnv, rel: string): Promise<Response | null> {
  if (!env.MEDIA || rel.includes('..')) return null;
  const res = await env.MEDIA.fetch(`http://media/${rel}`);
  if (!res.ok || (res.headers.get('content-type') ?? '').startsWith('application/json')) {
    await res.arrayBuffer();
    return null;
  }
  const type = MEDIA_TYPES[rel.slice(rel.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
  return new Response(res.body, {
    headers: { ...CORS, 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable' },
  });
}

async function mediaObject(request: Request, rel: string, env: IDevEnv): Promise<Response> {
  if (rel.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(rel)) {
    return new Response('bad media key', { status: 400, headers: CORS });
  }
  const target = `http://media/${rel}`;
  if (request.method === 'PUT') {
    const body = await request.arrayBuffer();
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'PUT', body, headers: request.headers }));
    if (!res.ok) return new Response(`media: put failed (${res.status})`, { status: 500, headers: CORS });
    await res.arrayBuffer();
    return new Response(null, { status: 200, headers: CORS });
  }
  if (request.method === 'DELETE') {
    const res = await env.MEDIA!.fetch(new Request(target, { method: 'DELETE' }));
    await res.arrayBuffer();
    return new Response(null, { status: res.ok || res.status === 404 ? 204 : 500, headers: CORS });
  }
  const hit = await serveMedia(env, rel);
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS });
}

async function serveS3(request: Request, url: URL, env: IDevEnv, path: string): Promise<Response | null> {
  if (!env.FILES || !path.startsWith(S3_PREFIX)) return null;
  const rest = path.slice(S3_PREFIX.length);
  const slash = rest.indexOf('/');
  const bucket = slash === -1 ? rest : rest.slice(0, slash);
  const keyPart = slash === -1 ? '' : rest.slice(slash + 1);
  const wantList = !keyPart || keyPart.endsWith('/') || url.searchParams.has('prefix');
  const prefix = url.searchParams.get('prefix') ?? keyPart;
  const listing = (contents: { Key: string; Size: number; ETag: string }[]) => new Response(
    JSON.stringify({ Name: bucket, Prefix: prefix, IsTruncated: false, Contents: contents }),
    { headers: { ...CORS, 'Content-Type': 'application/json' } },
  );

  if (bucket === 'content') {
    if (rawContentWrite(request, path)) return new Response('Use typed content commands', { status: 403, headers: CORS });
    if (wantList) {
      if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && prefix === PUBLISHED_PREFIX) {
        return listing((await devPublicPublished(env)).map((bare) => {
          const Key = PUBLISHED_PREFIX + bare;
          return { Key, Size: 0, ETag: `"${Key}"` };
        }));
      }
      if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && /^(pages|prefabs)\//.test(prefix)) {
        return listing(await devManagedList(env, prefix));
      }
      return listing(await listS3ContentWithVirtualWorkbench(env, prefix));
    }
    const virtualHit = await serveVirtualWorkbenchObject(request, env, keyPart);
    if (virtualHit) return virtualHit;
    return contentObject(request, keyPart, managedContentEnv(env));
  }
  const zone = CODE_BUCKETS[bucket];
  if (!zone) return new Response('unknown bucket', { status: 404, headers: CORS });
  if (bucket === 'public-code' && keyPart.startsWith(MEDIA_PREFIX) && !wantList) {
    if (!env.MEDIA) return new Response('media folder not configured', { status: 501, headers: CORS });
    return mediaObject(request, keyPart.slice(MEDIA_PREFIX.length), env);
  }
  if (request.method !== 'GET') return new Response('read-only bucket', { status: 405, headers: CORS });
  if (wantList) {
    const contents = await listKeys(env, `${zone}/${prefix}`);
    return listing(contents.map((c) => ({ ...c, Key: c.Key.slice(zone.length + 1) })));
  }
  const hit = await serveObject(env, `${zone}/${keyPart}`, request);
  return hit ?? new Response('NoSuchKey', { status: 404, headers: CORS });
}

async function reloadStamp(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'reload');
  if (!res.ok) return '';
  return (await res.text()).trim();
}

async function statusLine(env: IDevEnv): Promise<string> {
  const res = await diskGet(env, 'dev.json');
  if (!res.ok) return '{"ok":true}';
  try {
    return JSON.stringify(JSON.parse(await res.text()));
  } catch {
    return '{"ok":true}';
  }
}

function sseReloadPush(store: IMemoryBuildStore, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let unsubscribe: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const cleanup = () => {
    unsubscribe?.();
    unsubscribe = null;
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
      onAbort = null;
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string): boolean => {
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      let lastStatus = store.statusJson();
      if (!send(`retry: 1000\n\nevent: status\ndata: ${lastStatus}\n\n`)) return;

      const close = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed or cancelled.
        }
      };

      if (signal?.aborted) {
        close();
        return;
      }

      onAbort = close;
      signal?.addEventListener('abort', onAbort, { once: true });

      unsubscribe = store.subscribe((event) => {
        if (event === 'status') {
          const nextStatus = store.statusJson();
          if (nextStatus !== lastStatus) {
            lastStatus = nextStatus;
            send(`event: status\ndata: ${nextStatus}\n\n`);
          }
        } else if (event === 'reload') {
          send('data: reload\n\n');
        }
      });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}

function sseReload(env: IDevEnv, signal?: AbortSignal): Response {
  if (env.BUILD_STORE) return sseReloadPush(env.BUILD_STORE, signal);
  const encoder = new TextEncoder();
  const stop = new AbortController();
  const abortStream = () => stop.abort();
  signal?.addEventListener('abort', abortStream, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('retry: 1000\n\n'));
      const pump = async () => {
        try {
          let last = await reloadStamp(env);
          let status = '';
          while (!stop.signal.aborted) {
            const nowStatus = await statusLine(env);
            const now = await reloadStamp(env);
            const frames = (nowStatus === status ? '' : `event: status\ndata: ${nowStatus}\n\n`)
              + (now === last ? '' : 'data: reload\n\n');
            status = nowStatus;
            last = now;
            if (frames) {
              try {
                controller.enqueue(encoder.encode(frames));
              } catch {
                return;
              }
            }
            await abortableDelay(RELOAD_POLL_MS, stop.signal);
          }
        } finally {
          signal?.removeEventListener('abort', abortStream);
          try {
            controller.close();
          } catch {
            // Already closed or cancelled.
          }
        }
      };
      void pump();
    },
    cancel() {
      stop.abort();
      signal?.removeEventListener('abort', abortStream);
    },
  });
  return new Response(stream, {
    headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  });
}

function createLocalFetch(
  env: IDevEnv,
  state: IDevRuntimeState,
  extraOrigins: readonly string[] = [],
): typeof fetch {
  const real = fetch.bind(globalThis);
  const ownOrigins = new Set<string>();
  const addOrigin = (raw: string | undefined): void => {
    if (!raw) return;
    try {
      ownOrigins.add(new URL(raw).origin);
    } catch {
      // Ignore malformed origin.
    }
  };
  addOrigin(env.DEFAULT_PROVIDER_ORIGIN);
  for (const candidate of extraOrigins) addOrigin(candidate);

  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? (init ? new Request(input, init) : input) : new Request(input, init);
    if (!env.FILES || ownOrigins.size === 0) return real(request);
    const requestUrl = new URL(request.url);
    if (!ownOrigins.has(requestUrl.origin)) return real(request);
    const reqPath = devPathOf(requestUrl);
    if (reqPath === null) return new Response('bad request path', { status: 400 });
    if (rawContentWrite(request, reqPath)) return new Response('Use the private typed callback', { status: 403 });
    const s3 = await serveS3(request, requestUrl, env, reqPath);
    if (s3) return s3;
    if (request.method === 'GET' && reqPath.startsWith(`/${MEDIA_PREFIX}`)) {
      const media = await serveMedia(env, reqPath.slice(MEDIA_PREFIX.length + 1));
      return media ?? new Response('not found', { status: 404 });
    }
    const dispatch = (req: Request): Promise<Response> => (state.dispatch ? state.dispatch(req) : real(req));
    if (reqPath === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE) {
      return dispatch(request);
    }
    const key = keyFor(reqPath);
    if (key && (request.method === 'GET' || request.method === 'HEAD')) {
      const hit = await serveObject(env, key, request);
      if (hit) return hit;
    }
    const virtualInside = await handleVirtualPublicContent(request, env, reqPath);
    if (virtualInside) return virtualInside;
    const inside = await handleContent(request, requestUrl, managedContentEnv(env), reqPath);
    if (inside) return inside;
    if (
      reqPath.startsWith('/api/server-action')
      || reqPath.startsWith(CONTENT_PUBLIC_PREFIX)
      || reqPath === STATUS_PATH
      || reqPath === PING_PATH
    ) {
      return dispatch(request);
    }
    if (key) {
      return new Response('not found', { status: 404 });
    }
    return dispatch(request);
  };
}

function stateFor(env: IDevEnv, extraOrigins: readonly string[] = []): IDevRuntimeState {
  let state = runtimeStates.get(env);
  if (!state) {
    state = {
      worker: null,
      registry: null,
      localFetch: fetch.bind(globalThis),
    };
    state.localFetch = createLocalFetch(env, state, extraOrigins);
    runtimeStates.set(env, state);
  }
  return state;
}

function telemetryOf(state: IDevRuntimeState): IDevTelemetryState {
  if (!state.telemetry) {
    const secret = 'mosetta-dev-telemetry-local-secret';
    const store = new MemoryTelemetryStore(10_000);
    const ingest = new TelemetryIngestService({
      store,
      secret,
      flushIntervalMs: 0,
      filterBots: false,
      browserRateLimitPerMin: 2000,
    });
    state.telemetry = { store, ingest, secret };
  }
  return state.telemetry;
}

function devAttrFiltersOf(params: URLSearchParams): ITelemetryAttrFilter[] {
  const filters: ITelemetryAttrFilter[] = [];
  for (const [k, v] of params.entries()) {
    if (!k.startsWith('attr.')) continue;
    const key = k.slice(5);
    if (!isValidAttrKey(key) || !v) continue;
    filters.push({ key, value: v.slice(0, 256) });
    if (filters.length >= 8) break;
  }
  return filters;
}

async function loadDevTelemetryCatalog(env: IDevEnv, tel: IDevTelemetryState): Promise<IProjectTelemetryCatalog> {
  let descriptors: IDescriptorWithTelemetry[] = [];
  if (env.FILES) {
    try {
      const res = await diskGet(env, `${CURRENT}/public/modules.json`);
      if (res.ok) {
        const parsed: unknown = await res.json();
        if (Array.isArray(parsed)) descriptors = parsed as IDescriptorWithTelemetry[];
      } else {
        await res.arrayBuffer();
      }
    } catch {
      // Missing or invalid modules.json in dev — host events still available.
    }
  }
  const catalog = buildProjectTelemetryCatalog(DEV_PROJECT, descriptors);
  const paletteEvents = catalog.groups
    .filter((g) => g.source === 'palette')
    .flatMap((g) => g.events);
  tel.ingest.setProjectSchema(DEV_PROJECT, paletteEvents, catalog.schemaHash);
  return catalog;
}

async function handleDevTelemetry(request: Request, url: URL, env: IDevEnv, state: IDevRuntimeState, reqPath: string): Promise<Response | null> {
  if (reqPath === TELEMETRY_BEACON_PATH && (request.method === 'POST' || request.method === 'OPTIONS')) {
    const tel = telemetryOf(state);
    if (request.method === 'POST') {
      await loadDevTelemetryCatalog(env, tel);
    }
    const res = await tel.ingest.handle(request);
    await tel.ingest.flush();
    return res;
  }
  if (reqPath !== TELEMETRY_PATH && !reqPath.startsWith(`${TELEMETRY_PATH}/`)) return null;
  const tel = telemetryOf(state);
  const sub = reqPath.slice(TELEMETRY_PATH.length) || '/query';
  if (sub === '/emit') {
    if (request.method !== 'POST') return new Response(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED' } }), { status: 405, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
    let body: { name?: unknown; stage?: unknown; kind?: unknown; level?: unknown; route?: unknown; tileBrand?: unknown; tileName?: unknown; attrs?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return new Response(JSON.stringify({ error: { code: 'INVALID_JSON' } }), { status: 400, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
    }
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!name) return new Response(JSON.stringify({ error: { code: 'INVALID_EVENT' } }), { status: 400, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
    const catalog = await loadDevTelemetryCatalog(env, tel);
    const declared = catalog.events.find((ev) => ev.name === name);
    const rawAttrs = body.attrs && typeof body.attrs === 'object' && !Array.isArray(body.attrs)
      ? (body.attrs as Record<string, unknown>)
      : undefined;
    const attrs = declared ? validateEventAttrs(declared, rawAttrs).attrs : rawAttrs;
    const normalized = normalizeEvent(
      {
        name,
        kind: typeof body.kind === 'string' ? (body.kind as TTelemetryKind) : (declared?.kind ?? 'event'),
        level: typeof body.level === 'string' ? (body.level as TTelemetryLevel) : 'info',
        stage: typeof body.stage === 'string' ? (body.stage as TTelemetryStage) : (declared?.stage ?? 'client'),
        ...(attrs ? { attrs } : {}),
      },
      {
        projectId: DEV_PROJECT,
        traceId: newTraceId(),
        host: url.host,
        route: typeof body.route === 'string' ? body.route : '/workbench/telemetry',
        path: typeof body.route === 'string' ? body.route : '/workbench/telemetry',
        tile: {
          brand: typeof body.tileBrand === 'string' ? body.tileBrand : undefined,
          name: typeof body.tileName === 'string' ? body.tileName : undefined,
          side: 'component',
        },
      },
    );
    if (!normalized) return new Response(JSON.stringify({ error: { code: 'INVALID_EVENT' } }), { status: 400, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
    await tel.store.writeBatch([normalized]);
    return new Response(JSON.stringify({ accepted: 1 }), { status: 202, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED' } }), { status: 405, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
  await tel.ingest.flush();
  const p = url.searchParams;
  try {
    if (sub === '/schema') {
      const catalog = await loadDevTelemetryCatalog(env, tel);
      return new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (sub === '/query' || sub === '' || sub === '/') {
      const limitRaw = Number(p.get('limit') ?? '100');
      const offsetRaw = Number(p.get('offset') ?? '0');
      const result = await tel.store.query({
        projectId: DEV_PROJECT,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        ...(p.get('q') ? { q: p.get('q')! } : {}),
        ...(p.get('traceId') ? { traceId: p.get('traceId')! } : {}),
        ...(p.get('route') ? { route: p.get('route')! } : {}),
        ...(p.get('name') ? { name: p.get('name')! } : {}),
        ...(p.get('stage') ? { stage: p.get('stage') as TTelemetryStage } : {}),
        ...(p.get('kind') ? { kind: p.get('kind') as TTelemetryKind } : {}),
        ...(p.get('level') ? { level: p.get('level') as TTelemetryLevel } : {}),
        ...(p.get('tileName') ? { tileName: p.get('tileName')! } : {}),
        ...(p.get('errorFingerprint') ? { errorFingerprint: p.get('errorFingerprint')! } : {}),
        ...(p.get('search') ? { search: p.get('search')! } : {}),
        attrFilters: devAttrFiltersOf(p),
        limit: Number.isFinite(limitRaw) ? limitRaw : 100,
        offset: Number.isFinite(offsetRaw) ? offsetRaw : 0,
      });
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (sub === '/pipeline') {
      const result = await tel.store.pipeline({
        projectId: DEV_PROJECT,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        ...(p.get('q') ? { q: p.get('q')! } : {}),
        ...(p.get('route') ? { route: p.get('route')! } : {}),
        attrFilters: devAttrFiltersOf(p),
      });
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (sub === '/aggregate') {
      const result = await tel.store.aggregate({
        projectId: DEV_PROJECT,
        ...(p.get('from') ? { from: p.get('from')! } : {}),
        ...(p.get('to') ? { to: p.get('to')! } : {}),
        q: p.get('q') ?? '',
      });
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    if (sub === '/tail') {
      const rawQ = p.get('q') ?? '';
      let filterAst = null;
      if (rawQ.trim()) {
        const parsed = parseTelemetryQuery(extractFilterPart(rawQ));
        if (!parsed.ok) throw new TelemetryQueryError(parsed.error, parsed.offset);
        filterAst = parsed.query.filter;
      }
      const encoder = new TextEncoder();
      let unsubscribe: (() => void) | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(encoder.encode(': connected\n\n'));
          unsubscribe = tel.store.subscribe(DEV_PROJECT, (events) => {
            const matched = filterAst ? events.filter((ev) => evaluateFilter(filterAst, ev)) : events;
            if (matched.length === 0) return;
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(matched)}\n\n`));
            } catch {
              unsubscribe?.();
            }
          });
          request.signal.addEventListener('abort', () => {
            unsubscribe?.();
            try {
              controller.close();
            } catch {
              // already closed
            }
          });
        },
        cancel: () => {
          unsubscribe?.();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { ...CORS, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }
  } catch (err) {
    if (err instanceof TelemetryQueryError) {
      return new Response(JSON.stringify({ error: { code: 'INVALID_QUERY', message: err.message, offset: err.offset } }), {
        status: 400,
        headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    throw err;
  }
  return new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), { status: 404, headers: { ...CORS, 'content-type': 'application/json; charset=utf-8' } });
}

export async function serveDev(
  request: Request,
  env: IDevEnv,
  ctx?: IHostContext,
  privatePrincipal?: IDevContentPrincipal,
  shutdownSignal?: AbortSignal,
): Promise<Response> {
  const url = new URL(request.url);
  const reqPath = devPathOf(url);
  if (reqPath === null) return new Response('bad request path', { status: 400, headers: CORS });

  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (reqPath === PING_PATH) return new Response(null, { status: 204, headers: CORS });

  const state = stateFor(env);
  if (ctx && !state.ctx) state.ctx = ctx;
  if (shutdownSignal && !state.shutdownSignal) state.shutdownSignal = shutdownSignal;
  if (!state.dispatch) {
    state.dispatch = (req) => serveDev(req, env, state.ctx, undefined, state.shutdownSignal).catch(devContentFailure);
  }

  const bootstrap = await handleDevContentBootstrap(request, env, reqPath);
  if (bootstrap) return bootstrap;

  const devTelemetry = await handleDevTelemetry(request, url, env, state, reqPath);
  if (devTelemetry) return devTelemetry;

  const protectedCall = [PROJECT_MEMORY_PATH, DEV_MEMORY_REVOKE_PATH, '/__mosetta__/site/icon'].includes(reqPath)
    || reqPath.startsWith('/api/server-action')
    || reqPath === '/__mosetta__/content/commands'
    || reqPath === '/__mosetta__/project'
    || reqPath === DEV_INFO_PATH;
  const previewNavigation = request.method === 'GET'
    && (reqPath === PREVIEW_OPEN_PATH || url.searchParams.has('previewToken'));
  const principal = privatePrincipal ?? (
    protectedCall
      ? await devContentContext(request, env, await verifiedDevWrite(request, url, env, state))
      : previewNavigation
        ? await devContentContext(request, env, false)
        : null
  );

  const memory = await handleDevProjectMemory(request, env, principal, reqPath);
  if (memory) return memory;
  const icon = await handleDevSiteIcon(request, env, principal, reqPath);
  if (icon) return icon;
  const command = await handleDevContentCommands(request, env, principal, reqPath);
  if (command) return command;
  const information = handleDevContentInfo(request, env, principal, reqPath);
  if (information) return information;
  const devTiles = await handleDevTiles(request, url, env, reqPath);
  if (devTiles) return devTiles;
  if (rawContentWrite(request, reqPath)) return new Response('Use typed content commands', { status: 403, headers: CORS });
  const denied = await authorize(request, url, env, state, reqPath);
  if (denied) return denied;

  if (env.FILES) {
    if (reqPath === RELOAD_PATH) {
      const combined = shutdownSignal && request.signal
        ? AbortSignal.any([shutdownSignal, request.signal])
        : (shutdownSignal ?? request.signal);
      return sseReload(env, combined);
    }
    if (reqPath === STATUS_PATH) {
      if (env.BUILD_STORE) {
        return new Response(env.BUILD_STORE.statusJson(), {
          headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
        });
      }
      const res = await diskGet(env, 'dev.json');
      return new Response(res.ok ? res.body : '{"ok":true}', {
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
    await waitUnlocked(env, shutdownSignal);
    if (reqPath === PROVIDERS_PATH) {
      return new Response(JSON.stringify(connectorsFromSingleOrigin(url.origin)), {
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' },
      });
    }
  }

  const s3 = await serveS3(request, url, env, reqPath);
  if (s3) return s3;

  if (reqPath === TRANSLATE_PATH) {
    const answered = await handleTranslate(request, echoTranslator);
    return new Response(answered.body, {
      status: answered.status,
      headers: { ...CORS, ...Object.fromEntries(answered.headers) },
    });
  }

  if (reqPath === PREVIEW_OPEN_PATH) {
    if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && !principal) {
      return new Response('Local session required', { status: 403 });
    }
    const target = previewOpenTarget(url);
    return target ? Response.redirect(target.toString(), 302) : new Response('preview: previewToken and path, please', { status: 400 });
  }

  if (url.pathname === MEDIA_UPLOAD_PATH || url.pathname === MEDIA_COMPLETE_PATH) {
    const answered = await handleMediaUpload(request, null);
    return new Response(answered.body, {
      status: answered.status,
      headers: { ...CORS, ...Object.fromEntries(answered.headers) },
    });
  }

  if (request.method === 'GET' && reqPath.startsWith(`/${MEDIA_PREFIX}`)) {
    const media = await serveMedia(env, reqPath.slice(MEDIA_PREFIX.length + 1));
    if (media) return media;
  }

  const key = env.FILES ? keyFor(reqPath) : null;
  if (env.FILES && key && request.method === 'GET') {
    const extra: Record<string, string> = {};
    if (key.startsWith('public/') && key.endsWith('.js')) {
      const rel = key.slice('public/'.length);
      const map = await diskGet(env, `${CURRENT}/private/${rel}.map`);
      if (map.ok) extra.SourceMap = `/private/${rel.split('/').map(encodeURIComponent).join('/')}.map`;
      await map.arrayBuffer();
    }
    const hit = await serveObject(env, key, request, extra);
    if (hit) return hit;
  }

  if (env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE && reqPath === CONTENT_PUBLIC_PREFIX + PUBLISHED_PREFIX && request.method === 'GET') {
    const body = JSON.stringify(await devPublicPublished(env));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    const etag = '"' + [...digest].map((one) => one.toString(16).padStart(2, '0')).join('') + '"';
    const headers = { ...CORS, ETag: etag, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' };
    return new Response(request.headers.get('if-none-match') === etag ? null : body, {
      status: request.headers.get('if-none-match') === etag ? 304 : 200,
      headers,
    });
  }
  const virtualContent = await handleVirtualPublicContent(request, env, reqPath);
  if (virtualContent) return virtualContent;
  const content = await handleContent(request, url, managedContentEnv(env), reqPath);
  if (content) return content;

  if (
    request.method === 'GET'
    && (reqPath === '/workbench' || reqPath.startsWith('/workbench/'))
    && env.DEV_CONTENT_PROFILE === DEV_CONTENT_PROFILE
    && (request.headers.get('accept') ?? '').includes('text/html')
    && !url.searchParams.has('__mosetta_doc')
  ) {
    if (!(await hasDevSessionCookie(request, env))) {
      return renderWorkbenchLoginGuideHtml();
    }
  }

  {
    const headers = new Headers(request.headers);
    headers.delete(IDENTITY_HEADER);
    headers.delete(DRAFT_ACCESS_HEADER);
    if (principal) {
      headers.delete('authorization');
      headers.delete('x-amz-security-token');
      headers.set(IDENTITY_HEADER, DEV_CALLER);
      headers.set(DRAFT_ACCESS_HEADER, '1');
    }
    headers.delete(SERVICE_CALL_HEADER);
    headers.delete(BLOCK_GIVEN_HEADER);
    const safeUrl = new URL(request.url);
    if (principal) {
      for (const name of [...safeUrl.searchParams.keys()]) {
        if (name.toLowerCase().startsWith('x-amz-')) safeUrl.searchParams.delete(name);
      }
    }
    const init: RequestInit & { duplex?: 'half' } = { headers };
    if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
      init.duplex = 'half';
    }
    request = ProjectAccess.withContext(
      new Request(safeUrl, new Request(request, init)),
      { projectId: 'dev', scopeIds: principal ? ['common'] : [] },
    );
  }

  if (!state.worker) {
    state.worker = env.FILES
      ? new FactoryGate(env.LOADER ?? null, env.DEFAULT_PROVIDER_ORIGIN ?? '', state.localFetch, registryOf(env, state).providers)
      : FactoryGate.fromEnv(env);
  }

  const isWorkbench = reqPath === '/workbench' || reqPath.startsWith('/workbench/');
  const traceTelemetry = !isWorkbench && !reqPath.startsWith('/__mosetta__');
  const tel = traceTelemetry ? telemetryOf(state) : null;
  const trace = tel
    ? new RequestTrace({
      projectId: DEV_PROJECT,
      traceId: request.headers.get(TRACE_ID_HEADER) || undefined,
      host: url.host,
      path: url.pathname + url.search,
      stage: 'edge',
    })
    : null;
  if (trace && tel) {
    const vh = await dailyVisitorHash(tel.secret, DEV_PROJECT, '127.0.0.1', request.headers.get('user-agent') ?? '').catch(() => '');
    if (vh) trace.enrich({ visitorHash: vh });
    trace.step('request.start', 'edge', { attrs: { method: request.method } });
    trace.step('request.passed', 'gate');
  }
  const factoryTelemetry: IFactoryTelemetry | undefined = trace && tel
    ? {
      trace,
      clientConfigFor: async ({ route, pageId }) => {
        const ingestToken = await signIngestToken({
          projectId: DEV_PROJECT,
          traceId: trace.traceId,
          route,
          pageId,
          visitorHash: trace.currentContext.visitorHash,
          exp: Math.floor(Date.now() / 1000) + 1800,
        }, tel.secret);
        return {
          ingestUrl: TELEMETRY_BEACON_PATH,
          ingestToken,
          traceId: trace.traceId,
          projectId: DEV_PROJECT,
          route,
          pageId,
        };
      },
    }
    : undefined;

  const response = await state.worker.fetch(
    request,
    env,
    grantThrough(ctx, devStoreReadsThrough(ctx, principal), await devPreviewReadsThrough(request, env, ctx, principal)),
    undefined,
    devSecretsThrough(ctx),
    undefined,
    undefined,
    databaseThrough(ctx, DEV_PROJECT),
    devContentExecution(principal, env, ctx, url.origin),
    factoryTelemetry,
  );
  if (trace && tel) {
    trace.finish({ emit: (batch) => void tel.store.writeBatch(batch) }, response.status);
  }
  return response;
}

async function readIncomingBody(req: IncomingMessage): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const merged = Buffer.concat(chunks);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

async function toWebRequest(
  req: IncomingMessage,
  defaultHost: string,
  signal: AbortSignal,
): Promise<Request> {
  const hostHeader = req.headers.host ?? defaultHost;
  const url = `http://${hostHeader}${req.url ?? '/'}`;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const one of value) headers.append(name, one);
    } else {
      headers.set(name, value);
    }
  }
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers, signal });
  }
  const body = await readIncomingBody(req);
  const payload = body.byteLength > 0 ? new Uint8Array(body) : undefined;
  return new Request(url, { method, headers, body: payload, signal });
}

function waitDrainOrClose(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      res.off('error', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
    res.once('error', done);
  });
}

async function writeWebResponse(
  response: Response,
  res: ServerResponse,
  shutdownSignal: AbortSignal,
): Promise<void> {
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }
  res.statusCode = response.status;
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue;
    res.setHeader(key, value);
  }
  if (setCookies.length > 0) {
    res.setHeader('set-cookie', setCookies);
  }

  if (!response.body) {
    res.end();
    return;
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    res.flushHeaders();
  }

  const reader = response.body.getReader();
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  res.once('close', cancelReader);
  shutdownSignal.addEventListener('abort', cancelReader, { once: true });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed || res.writableEnded || shutdownSignal.aborted) break;
      if (value && value.byteLength > 0) {
        const ok = res.write(value);
        if (!ok) await waitDrainOrClose(res);
      }
    }
  } catch {
    // Client disconnected or stream aborted during shutdown.
  } finally {
    res.off('close', cancelReader);
    shutdownSignal.removeEventListener('abort', cancelReader);
    await reader.cancel().catch(() => undefined);
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  }
}

function toRuntimeRequest(input: RequestInfo | URL, init: RequestInit | undefined, origin: string): Request {
  if (input instanceof Request) {
    return init ? new Request(input, init) : input;
  }
  const target = typeof input === 'string' ? new URL(input, origin) : input;
  return new Request(target, init);
}

interface IDevRuntimeFetchers {
  readonly files: IFetcher;
  readonly pages: IFetcher;
  readonly prefabs: IFetcher;
  readonly media: IFetcher;
  readonly app: IFetcher;
  readonly secrets: IFetcher;
}

interface IInternalDevRuntimeOptions {
  readonly origin?: string;
  readonly providerOrigin?: string;
  readonly providersJson?: string;
  readonly appRoot?: string;
  readonly contentProfile?: IDevContentProfileConfig | null;
  readonly loader?: IWorkerLoader;
  readonly ownsLoader?: boolean;
  readonly localOutbound?: boolean;
  readonly limits?: Partial<IIntersectionLimits>;
  readonly onLimitViolation?: (error: IntersectionLimitError, isolateName: string) => void;
  readonly databaseDir: string;
  readonly fetchers: IDevRuntimeFetchers;
  readonly buildStore?: IMemoryBuildStore;
  readonly log?: (line: string) => void;
}

async function createDevRuntimeCore(options: IInternalDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  const origin = new URL(options.origin ?? DEFAULT_DEV_RUNTIME_ORIGIN).origin;
  const providerOrigin = options.providerOrigin ?? `${origin}/`;
  const contentProfile = options.contentProfile ?? null;

  if (
    contentProfile
    && (!/^[a-f0-9]{64}$/.test(contentProfile.root)
      || !/^[a-f0-9]{96}$/.test(contentProfile.bootstrap)
      || !Number.isSafeInteger(contentProfile.expiresAtMs))
  ) {
    throw new Error('invalid managed local content profile');
  }

  const ownsLoader = options.ownsLoader ?? !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    limits: {
      enforceSsrf: false,
      ...options.limits,
    },
    onLimitViolation: options.onLimitViolation,
  });

  const localOrigins = new Set<string>([origin]);
  try {
    localOrigins.add(new URL(providerOrigin).origin);
  } catch {
    // Ignore malformed providerOrigin.
  }

  let stateRef: IDevRuntimeState | null = null;
  const resolvedLimits = resolveIntersectionLimits(options.limits);
  const allowedOriginsSet = new Set<string>(resolvedLimits.allowedFetchOrigins);
  const realFetch = fetch.bind(globalThis);

  const makeLocalOutbound = (isolateName: string) => ({
    async fetch(req: Request): Promise<Response> {
      let reqOrigin: string | null = null;
      try {
        reqOrigin = new URL(req.url).origin;
      } catch {
        reqOrigin = null;
      }
      if (reqOrigin && localOrigins.has(reqOrigin)) {
        return stateRef!.localFetch(req);
      }
      if (resolvedLimits.enforceSsrf && isBlockedInternalUrl(req.url, allowedOriginsSet)) {
        const err = new IntersectionLimitError(
          'BLOCKED_INTERNAL_FETCH',
          `Blocked internal network fetch (SSRF guard, CF ∩ VPS intersection): ${req.url}`,
          { url: req.url },
        );
        options.onLimitViolation?.(err, isolateName);
        throw err;
      }
      return realFetch(req);
    },
  });

  const attachLocalOutbound = (code: IWorkerCode, isolateName: string): IWorkerCode => (
    code.globalOutbound == null
      ? { ...code, globalOutbound: makeLocalOutbound(isolateName) }
      : code
  );

  const effectiveLoader: IWorkerLoader = options.localOutbound
    ? {
      get(name, factory) {
        return loader.get(name, async () => attachLocalOutbound(await factory(), name));
      },
      ...(loader.load
        ? {
          load(code) {
            return loader.load!(attachLocalOutbound(code, 'once'));
          },
        }
        : {}),
    }
    : loader;

  const shutdownController = new AbortController();

  let projectDatabase: NodeProjectDatabase | null = null;
  let devContentProject: DevContentProject | null = null;

  try {
    projectDatabase = new NodeProjectDatabase(options.databaseDir, { businessOnly: Boolean(contentProfile) });

    const { files, pages, prefabs, media, app, secrets } = options.fetchers;

    const baseEnv: IDevEnv = {
      DEFAULT_PROVIDER_ORIGIN: providerOrigin,
      PROVIDERS: options.providersJson,
      LOADER: effectiveLoader,
      FILES: files,
      ...(options.buildStore ? { BUILD_STORE: options.buildStore } : {}),
      PAGES: pages,
      PREFABS: prefabs,
      MEDIA: media,
      APP: app,
      DEV_SECRETS: secrets,
      ...(options.appRoot ? { DEV_APP_ROOT: options.appRoot } : {}),
      ...(contentProfile
        ? {
          DEV_CONTENT_PROFILE,
          DEV_CONTENT_ROOT: contentProfile.root,
          DEV_CONTENT_BOOTSTRAP: contentProfile.bootstrap,
          DEV_CONTENT_BOOTSTRAP_EXPIRES: String(contentProfile.expiresAtMs),
        }
        : {}),
    };

    if (contentProfile) {
      let contentDbPath: string;
      if (contentProfile.stateDir === ':memory:') {
        contentDbPath = ':memory:';
      } else {
        fs.mkdirSync(contentProfile.stateDir, { recursive: true, mode: 0o700 });
        contentDbPath = path.join(contentProfile.stateDir, 'content-profile.sqlite');
      }
      const contentStorage = openNodeSqlStorage(contentDbPath);
      devContentProject = new DevContentProject(contentStorage, baseEnv);
    }

    const env: IDevEnv = devContentProject ? { ...baseEnv, DEV_CONTENT_PROJECT: devContentProject } : baseEnv;
    const state = stateFor(env, [origin, providerOrigin]);
    stateRef = state;
    state.dispatch = (req) => serveDev(req, env, state.ctx, undefined, state.shutdownSignal).catch(devContentFailure);
    const db = projectDatabase;

    const ctx: IHostContext = {
      exports: {
        StoreCapability: ({ props }: { readonly props: IHostStoreGrant }) => createStoreCapability(props, state.localFetch),
        DevSecrets: createDevSecretsFactory(secrets),
        DevStoreRead: createDevStoreReadFactory(env),
        DatabaseCapability: () => db,
        DevCallerOutbound: ({ props }: { readonly props: IDevContentCallbackProps }) => ({
          fetch: async (callbackRequest: Request): Promise<Response> => {
            try {
              const forwarded = devContentCallbackRequest(callbackRequest, props);
              if (!(await verifyDevContentPrincipal(env, props.principal))) {
                return new Response('Local principal expired', { status: 403 });
              }
              return await serveDev(forwarded, env, ctx, props.principal, shutdownController.signal);
            } catch (error) {
              return devContentFailure(error);
            }
          },
        }),
      },
    };

    state.ctx = ctx;
    state.shutdownSignal = shutdownController.signal;

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        shutdownController.abort();
        devContentProject?.close();
        db.close();
        if (ownsLoader && loader instanceof NodeWorkerLoader) {
          await loader.dispose();
        }
      })();
      return closePromise;
    };

    return {
      origin,
      fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
        const webReq = toRuntimeRequest(input, init, origin);
        return serveDev(webReq, env, ctx, undefined, shutdownController.signal).catch(devContentFailure);
      },
      close,
    };
  } catch (error) {
    shutdownController.abort();
    devContentProject?.close();
    projectDatabase?.close();
    if (ownsLoader && loader instanceof NodeWorkerLoader) {
      await loader.dispose();
    }
    throw error;
  }
}

function createNodeDevRuntimeWithOutbound(
  options: IDevRuntimeOptions,
  localOutbound: boolean,
): Promise<IDevRuntimeHandle> {
  const contentBase = options.contentRoot ?? options.appRoot;
  const databaseDir = options.databaseDir ?? path.join(options.appRoot, '.mosetta', 'database');
  if (!options.buildStore && !options.staticDir) {
    throw new Error('createNodeDevRuntime requires either buildStore or staticDir');
  }
  const filesFetcher = options.buildStore
    ? options.buildStore.fetcher
    : createDiskFetcher(options.staticDir!, { writable: false });

  return createDevRuntimeCore({
    origin: options.origin,
    providerOrigin: options.providerOrigin,
    providersJson: options.providersJson,
    appRoot: options.appRoot,
    contentProfile: options.contentProfile,
    loader: options.loader,
    localOutbound,
    limits: options.limits,
    onLimitViolation: options.onLimitViolation,
    databaseDir,
    buildStore: options.buildStore,
    log: options.log,
    fetchers: {
      files: filesFetcher,
      pages: createDiskFetcher(path.join(contentBase, 'pages'), { writable: true }),
      prefabs: createDiskFetcher(path.join(contentBase, 'prefabs'), { writable: true }),
      media: createDiskFetcher(path.join(contentBase, 'media'), { writable: true }),
      app: createDiskFetcher(options.appRoot, { writable: false }),
      secrets: createDiskFetcher(path.join(options.appRoot, '.mosetta'), { writable: false }),
    },
  });
}

/**
 * Creates a completely portless pure-JS Node dev runtime (`Request -> Response`, zero bound TCP
 * ports). Uses `node:sqlite`, `diskFetcher`, and `IWorkerLoader` (defaulting to an owned
 * `NodeWorkerLoader` with `enforceSsrf: false` that is disposed on `close()`).
 */
export async function createNodeDevRuntime(options: IDevRuntimeOptions): Promise<IDevRuntimeHandle> {
  return createNodeDevRuntimeWithOutbound(options, true);
}

/**
 * Creates a pure in-RAM, portless Node dev runtime (`Request -> Response`, zero disk I/O, zero
 * bound TCP ports). All build artifacts, content files, secrets, and SQLite databases live solely
 * in memory.
 */
export async function createMemoryDevRuntime(
  options: IMemoryDevRuntimeOptions = {},
): Promise<IMemoryDevRuntimeHandle> {
  const buildStore = options.buildStore ?? createMemoryBuildStore(options.files);
  const content = toMemoryFileMap(options.content);
  const contentProfile: IDevContentProfileConfig | null = options.contentProfile
    ? {
      ...options.contentProfile,
      stateDir: options.contentProfile.stateDir ?? ':memory:',
    }
    : null;

  const ownsLoader = !options.loader;
  const loader = options.loader ?? new NodeWorkerLoader({
    ...options.loaderOptions,
    maxWarmIsolates: options.maxWarmIsolates ?? options.loaderOptions?.maxWarmIsolates,
    limits: {
      enforceSsrf: false,
      ...options.limits,
    },
    onLimitViolation: options.onLimitViolation ?? options.loaderOptions?.onLimitViolation,
  });

  const handle = await createDevRuntimeCore({
    origin: options.origin,
    providerOrigin: options.providerOrigin,
    providersJson: options.providersJson,
    appRoot: options.appRoot,
    contentProfile,
    loader,
    ownsLoader,
    localOutbound: true,
    limits: options.limits,
    onLimitViolation: options.onLimitViolation ?? options.loaderOptions?.onLimitViolation,
    databaseDir: ':memory:',
    buildStore,
    log: options.log,
    fetchers: {
      files: buildStore.fetcher,
      pages: createPrefixedMemoryFetcher(content, 'pages', { writable: true }),
      prefabs: createPrefixedMemoryFetcher(content, 'prefabs', { writable: true }),
      media: createPrefixedMemoryFetcher(content, 'media', { writable: true }),
      app: createMemoryFetcher(content, { writable: false }),
      secrets: createPrefixedMemoryFetcher(content, '.mosetta', { writable: false }),
    },
  });

  return {
    origin: handle.origin,
    buildStore,
    get files() {
      return buildStore.files;
    },
    content,
    fetch: (input, init) => handle.fetch(input, init),
    close: () => handle.close(),
  };
}

/**
 * Starts the pure-JS Node single-port dev server (`node:http` + `node:sqlite` + `diskFetcher`).
 * Supports `port: 0` (ephemeral port) and clean `close()` without hanging SSE or SQLite handles.
 */
export async function startNodeDevServer(options: IDevServerOptions): Promise<IDevServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const shutdownController = new AbortController();

  let boundPort = options.port;
  let resolveRuntime!: (handle: IDevRuntimeHandle) => void;
  let rejectRuntime!: (error: unknown) => void;
  const runtimeReady = new Promise<IDevRuntimeHandle>((resolve, reject) => {
    resolveRuntime = resolve;
    rejectRuntime = reject;
  });
  let runtime: IDevRuntimeHandle | null = null;

  const server = http.createServer((req, res) => {
    const reqAbort = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    const onShutdown = () => reqAbort.abort();
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);
    shutdownController.signal.addEventListener('abort', onShutdown, { once: true });

    const cleanupListeners = () => {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
      shutdownController.signal.removeEventListener('abort', onShutdown);
    };

    void (async () => {
      try {
        const activeRuntime = runtime ?? await runtimeReady;
        const webReq = await toWebRequest(req, `${host}:${boundPort}`, reqAbort.signal);
        const response = await activeRuntime.fetch(webReq);
        await writeWebResponse(response, res, shutdownController.signal);
      } catch (error) {
        options.log?.(`[dev-server] request error: ${error instanceof Error ? error.message : String(error)}`);
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('Internal Server Error');
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      } finally {
        cleanupListeners();
      }
    })();
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === 'string') {
      throw new Error('Failed to determine bound dev server port');
    }
    boundPort = address.port;
    const origin = `http://${host}:${boundPort}`;

    runtime = await createNodeDevRuntimeWithOutbound({
      origin,
      providerOrigin: options.providerOrigin,
      staticDir: options.staticDir,
      buildStore: options.buildStore,
      appRoot: options.appRoot,
      contentRoot: options.contentRoot,
      providersJson: options.providersJson,
      contentProfile: options.contentProfile,
      loader: options.loader,
      log: options.log,
    }, false);
    resolveRuntime(runtime);

    let closePromise: Promise<void> | null = null;
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        shutdownController.abort();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeIdleConnections?.();
          server.closeAllConnections?.();
        });
        await runtime?.close();
      })();
      return closePromise;
    };

    return { port: boundPort, origin, close };
  } catch (error) {
    rejectRuntime(error);
    void runtimeReady.catch(() => undefined);
    shutdownController.abort();
    server.close();
    await runtime?.close();
    throw error;
  }
}
