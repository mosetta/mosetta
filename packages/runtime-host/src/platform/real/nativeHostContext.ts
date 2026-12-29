import { Errors } from '@mosetta/core';
import type { TCodeIoProps } from '@mosetta/host-platform/authorities';
import type {
  IPreviewInvocationProps,
  IResourceReadInvocationProps,
  IRootPersonalInvocationProps,
  IRootPlatformInvocationProps,
} from '@mosetta/host-platform/bridges';
import type { ICallerOutboundProps, ISecretsGrantProps } from '@mosetta/host-platform/host';
import type { ICallerFetch } from '@mosetta/server-action/core';
import type { IDatabaseRpc } from '@mosetta/server-action/server';
import type { ProjectSecrets } from '@mosetta/server/secrets';
import type { IHostContext } from '@mosetta/server/storeCapability';
import { createStoreCapability } from '@mosetta/server/storeGrant';
import type { IHostStoreGrant } from '@mosetta/server/storeGrant';
import type { IServiceInvocationProps } from '@mosetta/services';
import { safeStoreKey } from '@mosetta/stores';
import type { IPutMeta, IStoreCapability } from '@mosetta/stores';
import { RuntimeHostError } from '../../errors/runtimeHostError';
import { NATIVE_STORE_ENDPOINT } from '../nativeSchema';
import { createNativeInvokeFetcher, createNativeStoreFetch, decodeBase64Bytes } from '../sqlAdapter';
import type { INativeInvokeBinding, INativeStoreBinding } from '../sqlAdapter';
import { registerCapDescriptor } from './nativeLoader';
import { decodeStoreGrant, encodeStoreGrant } from './nativeStoreGrant';
import type { INativeRealConfig } from './nativeTypes';

export interface INativeHostExportsOptions {
  readonly storeFetch: typeof fetch;
  readonly projectDatabase: (projectId: string) => IDatabaseRpc;
  readonly secrets: () => ProjectSecrets | null;
  readonly cabinetProjectId: () => string | undefined;
  readonly callerOutbound?: (request: Request, props: ICallerOutboundProps) => Promise<Response>;
  readonly personalMemory?: (request: Request, props: IRootPersonalInvocationProps) => Promise<Response>;
  readonly platformControl?: (request: Request, props: IRootPlatformInvocationProps) => Promise<Response>;
  readonly codeIo?: (request: Request, props: TCodeIoProps) => Promise<Response>;
  readonly serviceInvocation?: (request: Request, props: IServiceInvocationProps) => Promise<Response>;
  readonly serviceCallback?: (request: Request, props: IServiceInvocationProps) => Promise<Response>;
  readonly resourceReadInvocation?: (request: Request, props: IResourceReadInvocationProps) => Promise<Response>;
  readonly previewRead?: (request: Request, props: IPreviewInvocationProps) => Promise<Response>;
  readonly targetWorker?: string;
}

function matchOriginKey(url: URL, originBase: string): string | null {
  if (!originBase) return null;
  let parsed: URL;
  try {
    parsed = new URL(originBase);
  } catch {
    // fallback: malformed origin cannot match request URL
    return null;
  }
  if (url.origin !== parsed.origin) return null;
  const basePath = parsed.pathname.replace(/\/+$/, '');
  if (!url.pathname.startsWith(`${basePath}/`)) return null;
  try {
    const raw = url.pathname.slice(basePath.length + 1).split('/').map(decodeURIComponent).join('/');
    return safeStoreKey(raw);
  } catch {
    // fallback: invalid store key falls back to regular routing
    return null;
  }
}

function buildObjectHeaders(meta: { readonly contentType?: string; readonly etag?: string; readonly size?: number }): Headers {
  const headers = new Headers();
  if (meta.contentType) headers.set('content-type', meta.contentType);
  if (meta.etag) headers.set('etag', meta.etag);
  if (meta.size !== undefined) headers.set('content-length', String(meta.size));
  return headers;
}

async function readStoreResponse(opts: {
  readonly store: INativeStoreBinding;
  readonly bucket: string;
  readonly key: string;
  readonly method: string;
  readonly ifNoneMatch: string | null;
}): Promise<Response> {
  const { store, bucket, key, method, ifNoneMatch } = opts;
  if (method === 'HEAD') {
    const meta = await store.head(key, bucket);
    if (!meta.found) return new Response(null, { status: 404 });
    const headers = buildObjectHeaders(meta);
    return new Response(null, { status: ifNoneMatch && meta.etag === ifNoneMatch ? 304 : 200, headers });
  }
  const obj = await store.get(key, bucket);
  if (!obj.found) return new Response('Not found', { status: 404 });
  const headers = buildObjectHeaders({ contentType: obj.contentType, etag: obj.etag });
  if (ifNoneMatch && obj.etag === ifNoneMatch) return new Response(null, { status: 304, headers });
  const bytes = obj.bodyBase64 !== undefined
    ? decodeBase64Bytes(obj.bodyBase64)
    : new TextEncoder().encode(obj.body ?? '');
  return new Response(bytes.slice(), { status: 200, headers });
}

/**
 * Zero-hop internal fetch for real `mosetta-rt` platform bundles:
 * serves `NATIVE_STORE_ENDPOINT` and public `code.*`/`cdn.*` reads directly via `env.STORE`,
 * routes internal platform hosts via `env.INVOKE`, and delegates external URLs to `globalThis.fetch`.
 */
export function createNativeLoopbackFetch(
  cfg: INativeRealConfig,
  store: INativeStoreBinding,
  invoke: INativeInvokeBinding,
): typeof fetch {
  const storeOrigin = new URL(NATIVE_STORE_ENDPOINT).origin;
  const rawStoreFetch = createNativeStoreFetch(store, NATIVE_STORE_ENDPOINT, {
    code: cfg.codeBucket,
    codePrivate: cfg.codePrivateBucket,
    projects: cfg.projectsBucket,
    cdn: cfg.cdnBucket,
  });
  const authFetcher = createNativeInvokeFetcher(invoke, 'sys:auth');
  const apiFetcher = createNativeInvokeFetcher(invoke, 'sys:api');
  const platformFetcher = createNativeInvokeFetcher(invoke, 'sys:platform');

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    let url: URL;
    try {
      url = new URL(req.url);
    } catch {
      // fallback: non-URL fetch inputs delegate directly to global fetch
      return globalThis.fetch(req);
    }
    if (url.origin === storeOrigin) return rawStoreFetch(req);

    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD') {
      const ifNoneMatch = req.headers.get('if-none-match');
      const codeKey = matchOriginKey(url, cfg.codeOrigin);
      if (codeKey) return readStoreResponse({ store, bucket: cfg.codeBucket, key: codeKey, method, ifNoneMatch });
      const cdnKey = matchOriginKey(url, cfg.cdnOrigin);
      if (cdnKey) return readStoreResponse({ store, bucket: cfg.cdnBucket, key: cdnKey, method, ifNoneMatch });
    }

    const host = url.hostname.toLowerCase();
    if (host === cfg.authHost) return authFetcher.fetch(req);
    if (host === cfg.apiHost) return apiFetcher.fetch(req);
    if (
      host === cfg.cabinetHost
      || host === cfg.platformDomain
      || host === cfg.projectsDomain
      || host.endsWith(`.${cfg.projectsDomain}`)
    ) {
      return platformFetcher.fetch(req);
    }
    return globalThis.fetch(req);
  };
}

function makeFetcherExport<TProps>(
  service: string,
  targetWorker: string,
  handler: (request: Request, props: TProps) => Promise<Response>,
): (options: { readonly props: TProps }) => ICallerFetch {
  return ({ props }) => registerCapDescriptor(
    { fetch: (request: Request) => handler(request, props) },
    { __mosettaCap: 'fetcher', target: targetWorker, service, props },
  );
}

/** Builds portable `IHostContext` whose capability stubs carry cross-isolate descriptors for `NativeWorkerLoader`. */
export function createNativeHostContext(
  options: INativeHostExportsOptions,
  waitUntil?: (work: Promise<unknown>) => void,
): IHostContext {
  const targetWorker = options.targetWorker ?? 'sys:platform';
  const exportsObj: Record<string, unknown> = {
    StoreCapability: ({ props }: { readonly props: IHostStoreGrant }): IStoreCapability => registerCapDescriptor(
      createStoreCapability(props, options.storeFetch),
      { __mosettaCap: 'store', target: targetWorker, grant: encodeStoreGrant(props, targetWorker) },
    ),
    DatabaseCapability: ({ props }: { readonly props: { readonly project: string } }): IDatabaseRpc => registerCapDescriptor(
      options.projectDatabase(props.project),
      { __mosettaCap: 'database', project: props.project },
    ),
    SecretsCapability: ({ props }: { readonly props: ISecretsGrantProps }) => registerCapDescriptor(
      {
        async get(name: string): Promise<string | null> {
          const secrets = options.secrets();
          if (!secrets) throw new RuntimeHostError('SECRETS_UNAVAILABLE', `No secrets configured on this host (requested ${name})`);
          const cabinetId = options.cabinetProjectId()?.trim();
          if (cabinetId && cabinetId === props.project) {
            throw new RuntimeHostError('CAPABILITY_FORBIDDEN', 'Cabinet secrets require a typed Root operation');
          }
          return secrets.resolve(props.project, props.namespace, props.module, name);
        },
      },
      { __mosettaCap: 'secrets', target: targetWorker, props },
    ),
  };

  const fetchers: ReadonlyArray<readonly [string, ((req: Request, props: never) => Promise<Response>) | undefined]> = [
    ['CallerOutbound', options.callerOutbound],
    ['PersonalMemory', options.personalMemory],
    ['PlatformControl', options.platformControl],
    ['CodeIo', options.codeIo],
    ['ServiceInvocation', options.serviceInvocation],
    ['ServiceCallback', options.serviceCallback],
    ['ResourceReadInvocation', options.resourceReadInvocation],
    ['PreviewRead', options.previewRead],
  ];
  for (const [name, handler] of fetchers) {
    if (handler) exportsObj[name] = makeFetcherExport(name, name === 'CodeIo' ? 'sys:api' : targetWorker, handler);
  }
  return { exports: exportsObj, ...(waitUntil ? { waitUntil } : {}) };
}

async function handleStoreCap(request: Request, options: INativeHostExportsOptions): Promise<Response> {
  const method = request.headers.get('x-mosetta-cap-method') ?? '';
  const key = request.headers.get('x-mosetta-cap-key') ?? '';
  const grant = decodeStoreGrant(JSON.parse(request.headers.get('x-mosetta-cap-grant') ?? 'null'), options);
  const cap = createStoreCapability(grant, options.storeFetch);
  if (method === 'get') return cap.get(key);
  if (method === 'conditionalGet') return cap.conditionalGet(key, request.headers.get('x-mosetta-cap-etag'));
  if (method === 'list') return Response.json(await cap.list(key));
  if (method === 'delete') return cap.delete(key);
  if (method === 'put') {
    const metaRaw = request.headers.get('x-mosetta-cap-meta');
    const meta = metaRaw ? (JSON.parse(metaRaw) as IPutMeta) : undefined;
    return cap.put(key, new Uint8Array(await request.arrayBuffer()), meta);
  }
  return Response.json({ error: `Unknown store capability method: ${method}` }, { status: 400 });
}

async function handleSecretsCap(request: Request, options: INativeHostExportsOptions): Promise<Response> {
  const body = (await request.json()) as { readonly props: ISecretsGrantProps; readonly name: string };
  const secrets = options.secrets();
  if (!secrets) return Response.json({ error: 'Secrets unavailable' }, { status: 503 });
  const cabinetId = options.cabinetProjectId()?.trim();
  if (cabinetId && cabinetId === body.props.project) {
    return Response.json({ error: 'Cabinet secrets require a typed Root operation' }, { status: 403 });
  }
  const value = await secrets.resolve(body.props.project, body.props.namespace, body.props.module, body.name);
  return Response.json({ value });
}

async function handleFetcherCap(request: Request, options: INativeHostExportsOptions): Promise<Response> {
  const kind = request.headers.get('x-mosetta-cap-kind') ?? '';
  const props = JSON.parse(request.headers.get('x-mosetta-cap-props') ?? 'null') as never;
  const origUrl = request.headers.get('x-mosetta-cap-orig-url') ?? request.url;
  const headers = new Headers(request.headers);
  for (const h of ['x-mosetta-target-worker', 'x-mosetta-cap-kind', 'x-mosetta-cap-props', 'x-mosetta-cap-orig-url']) {
    headers.delete(h);
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  const innerReq = new Request(origUrl, {
    method: request.method,
    headers,
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  });
  const table: Record<string, ((req: Request, p: never) => Promise<Response>) | undefined> = {
    CallerOutbound: options.callerOutbound,
    PersonalMemory: options.personalMemory,
    PlatformControl: options.platformControl,
    CodeIo: options.codeIo,
    ServiceInvocation: options.serviceInvocation,
    ServiceCallback: options.serviceCallback,
    ResourceReadInvocation: options.resourceReadInvocation,
    PreviewRead: options.previewRead,
  };
  const handler = table[kind];
  if (!handler) return Response.json({ error: `Unknown fetcher capability: ${kind}` }, { status: 404 });
  return handler(innerReq, props);
}

/** Stateless `/__mosetta_rt_cap__/*` dispatcher invoked by dynamic `FactoryGate` sub-isolates via `env.INVOKE`. */
export async function handleNativeCapabilityRequest(
  request: Request,
  options: INativeHostExportsOptions,
): Promise<Response> {
  const subpath = new URL(request.url).pathname.slice('/__mosetta_rt_cap__/'.length);
  try {
    if (subpath === 'store') return await handleStoreCap(request, options);
    if (subpath === 'secrets') return await handleSecretsCap(request, options);
    if (subpath === 'telemetry') return Response.json({ ok: true });
    if (subpath === 'fetcher') return await handleFetcherCap(request, options);
    return Response.json({ error: `Unknown capability endpoint: ${subpath}` }, { status: 404 });
  } catch (caught) {
    if (caught instanceof RuntimeHostError && caught.code === 'CAPABILITY_FORBIDDEN') {
      return Response.json({ error: 'Forbidden' }, { status: 403 });
    }
    return Response.json({ error: Errors.toError(caught).message }, { status: 500 });
  }
}
