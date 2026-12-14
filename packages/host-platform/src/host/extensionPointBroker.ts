import { Errors, isValidExtensionName } from '@mosetta/core/internal';
import { parseTileId } from '@mosetta/core/naming';
import { EXTENSION_POINT_PATH, serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IExtensionPointItem, IExtensionPointResponse, IModuleDescription } from '@mosetta/server-action/core';
import { selectExtensionPointCandidates } from '@mosetta/server/factoryGate';
import type { IExtensionPointCandidate } from '@mosetta/server/factoryGate';
import { PRIMARY_TILE_HOST, tileHostOf } from '@mosetta/stores';
import type { IHostConfig } from './hostConfigTypes';
import { mayHere, maySomewhere } from './people';

const DEFAULT_TIMEOUT_MS = 3_000;

interface IOfferListingModule {
  readonly module: string;
  readonly actions: readonly IDescribedAction[];
}

export interface IQueryExtensionPointOptions {
  readonly point: string;
  readonly input?: unknown;
  readonly request: Request;
  readonly config: IHostConfig;
  readonly invoke: (actionRequest: Request) => Promise<Response>;
  readonly timeoutMs?: number;
}

export function isExtensionPointRequest(request: Request, url: URL): boolean {
  return url.pathname === EXTENSION_POINT_PATH && (request.method === 'POST' || request.method === 'GET');
}

function sourceOfPalette(config: IHostConfig, pkg: string): string {
  const provider = config.providers.find((entry) => entry.store === 'private-code' && entry.palettes?.includes(pkg));
  return provider ? tileHostOf(provider) : PRIMARY_TILE_HOST;
}

function callerHasPermission(
  bounded: IHostConfig | null,
  person: string | null,
  permission: IDescribedAction['permission'],
): boolean {
  if (!permission) return true;
  if (!bounded || !person) return false;
  return (permission.target === 'resource' ? maySomewhere : mayHere)(bounded, person, permission.name);
}

async function isProviderAdmitted(
  candidate: IExtensionPointCandidate,
  options: { readonly config: IHostConfig; readonly bounded: IHostConfig | null; readonly person: string | null },
): Promise<boolean> {
  if (!callerHasPermission(options.bounded, options.person, candidate.action.permission)) return false;
  if (!options.config.actionCapabilityAdmission) return true;
  const outcome = await options.config.actionCapabilityAdmission({
    moduleId: candidate.moduleId,
    actionName: candidate.action.name,
    source: { store: 'provider-private', path: candidate.moduleId, provider: candidate.source },
    ...(candidate.action.capabilities !== undefined ? { capabilities: candidate.action.capabilities } : {}),
    ...(candidate.action.optionalCapabilities?.length ? { optionalCapabilities: candidate.action.optionalCapabilities } : {}),
    endpoint: null,
  });
  return !(outcome instanceof Response);
}

async function parseProviderReply(
  candidate: IExtensionPointCandidate,
  response: Response,
): Promise<IExtensionPointItem | null> {
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  const errorObj = (body as { error?: { code?: string; message?: string } } | null)?.error;
  if (!response.ok) {
    return {
      palette: candidate.palette,
      action: candidate.action.name,
      ok: false,
      error: {
        code: errorObj?.code ?? `HTTP_${response.status}`,
        message: errorObj?.message ?? `Provider returned ${response.status}`,
      },
    };
  }
  return { palette: candidate.palette, action: candidate.action.name, ok: true, data: body };
}

async function callSingleProvider(
  candidate: IExtensionPointCandidate,
  options: {
    readonly baseRequest: Request;
    readonly input: unknown;
    readonly timeoutMs: number;
    readonly invoke: (actionRequest: Request) => Promise<Response>;
  },
): Promise<IExtensionPointItem | null> {
  const url = new URL(serverActionRoute(candidate.moduleId, candidate.action.name), options.baseRequest.url);
  const headers = new Headers(options.baseRequest.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  headers.delete('content-length');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('PROVIDER_TIMEOUT'), options.timeoutMs);
  const actionRequest = new Request(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(options.input ?? {}),
    signal: controller.signal,
  });
  try {
    const raced = await Promise.race([
      options.invoke(actionRequest).then((response) => ({ timedOut: false as const, response })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve({ timedOut: true }), { once: true });
      }),
    ]);
    if (raced.timedOut) {
      return {
        palette: candidate.palette,
        action: candidate.action.name,
        ok: false,
        error: { code: 'PROVIDER_TIMEOUT', message: `Provider timed out after ${options.timeoutMs}ms` },
      };
    }
    return await parseProviderReply(candidate, raced.response);
  } catch (caught) {
    // fallback: isolate a provider crash so remaining providers still return data
    return {
      palette: candidate.palette,
      action: candidate.action.name,
      ok: false,
      error: { code: 'PROVIDER_ERROR', message: Errors.toError(caught).message },
    };
  } finally {
    clearTimeout(timer);
  }
}

function isOfferListingModule(raw: unknown): raw is IOfferListingModule {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as { module?: unknown; actions?: unknown };
  return typeof candidate.module === 'string' && Array.isArray(candidate.actions);
}

async function loadOfferMap(
  request: Request,
  config: IHostConfig,
  invoke: (actionRequest: Request) => Promise<Response>,
): Promise<{ readonly offers: ReadonlyMap<string, IModuleDescription>; readonly sources: ReadonlyMap<string, string> } | null> {
  const offersUrl = new URL('/api/server-action/', request.url);
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.delete('content-type');
  const reply = await invoke(new Request(offersUrl, { method: 'GET', headers }));
  if (!reply.ok) {
    await reply.body?.cancel();
    return null;
  }
  const listing: unknown = await reply.json().catch(() => null);
  const modules = (listing as { modules?: unknown } | null)?.modules;
  if (!Array.isArray(modules)) return null;
  const offers = new Map<string, IModuleDescription>();
  const sources = new Map<string, string>();
  for (const entry of modules as readonly unknown[]) {
    if (!isOfferListingModule(entry)) continue;
    offers.set(entry.module, { actions: entry.actions, handlers: [] });
    const parsed = parseTileId(entry.module);
    if (parsed) sources.set(entry.module, sourceOfPalette(config, parsed.pkg));
  }
  return { offers, sources };
}

/**
 * Host batch broker for Data Extension Points (`PM-0070`): discovers all connected, enabled,
 * and authorized (`user ∩ palette`) providers of `point` in O(1) SQL, invokes them in parallel
 * with bounded timeout and error isolation, and returns the combined `IExtensionPointResponse`.
 */
export async function queryExtensionPoint(options: IQueryExtensionPointOptions): Promise<IExtensionPointResponse> {
  const { point, input, request, config, invoke, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const loaded = await loadOfferMap(request, config, invoke);
  if (!loaded) return { point, results: [] };
  const candidates = selectExtensionPointCandidates({
    point,
    offers: loaded.offers,
    privateTileHostOf: loaded.sources,
    primaryHost: PRIMARY_TILE_HOST,
    disabledDistributions: config.disabledDistributions,
    disabledExtensions: config.disabledExtensions,
  });
  if (!candidates.length) return { point, results: [] };

  const caller = await config.identity?.caller() ?? null;
  const person = caller?.person.id ?? null;
  const current = caller?.current;
  const projectMatched = Boolean(person && current && (!config.projectId || current.projectId === config.projectId));
  const bounded: IHostConfig | null = projectMatched
    ? { ...config, people: new Map([[person!, current!.may]]), scopeIds: current!.scopeIds }
    : null;

  const admittedFlags = await Promise.all(candidates.map((candidate) => isProviderAdmitted(candidate, {
    config, bounded, person,
  })));
  const admitted = candidates.filter((_, index) => admittedFlags[index]);
  if (!admitted.length) return { point, results: [] };

  const settled = await Promise.all(admitted.map((candidate) => callSingleProvider(candidate, {
    baseRequest: request, input, timeoutMs, invoke,
  })));
  const results = settled.filter((item): item is IExtensionPointItem => item !== null);
  return { point, results };
}

/** HTTP handler for `POST /api/server-action/extension-point`. */
export async function handleExtensionPointHttp(options: {
  readonly request: Request;
  readonly config: IHostConfig;
  readonly invoke: (actionRequest: Request) => Promise<Response>;
  readonly timeoutMs?: number;
}): Promise<Response> {
  const { request, config, invoke, timeoutMs } = options;
  if (request.method !== 'POST') {
    return Response.json(
      { error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } },
      { status: 405, headers: { 'cache-control': 'no-store' } },
    );
  }
  const body = await request.json().catch(() => null) as { point?: unknown; input?: unknown } | null;
  if (!body || !isValidExtensionName(body.point)) {
    return Response.json(
      { error: { code: 'INVALID_EXTENSION_POINT', message: 'Supply a valid namespaced extension point' } },
      { status: 400, headers: { 'cache-control': 'no-store' } },
    );
  }
  const result = await queryExtensionPoint({ point: body.point, input: body.input, request, config, invoke, timeoutMs });
  return Response.json(result, { headers: { 'cache-control': 'no-store' } });
}
