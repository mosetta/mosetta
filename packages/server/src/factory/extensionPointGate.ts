import { compareVersions } from '@mosetta/content/versions';
import { Errors, isValidExtensionName } from '@mosetta/core/internal';
import type { IDisabledExtension } from '@mosetta/core/internal';
import { parseTileId } from '@mosetta/runtime/naming';
import { serverActionRoute } from '@mosetta/server-action/core';
import type { IDescribedAction, IExtensionPointItem, IModuleDescription } from '@mosetta/server-action/core';
import { PRIMARY_TILE_HOST } from '@mosetta/stores';
import { jsonErrorResponse, readCapped } from '../internal/httpHelpers';
import { disabledDistributionsOf } from '../siteComposition';
import { disabledExtensionsOf } from '../ssr/extensions';
import type { IGateDeps, ISiteAsked } from './gateRouting';

const DEFAULT_PROVIDER_TIMEOUT_MS = 3_000;

export interface IExtensionPointCandidate {
  readonly moduleId: string;
  readonly palette: string;
  readonly version: string;
  readonly source: string;
  readonly action: IDescribedAction;
}

function latestServerOffers(
  offers: ReadonlyMap<string, IModuleDescription>,
  disabledPkgs: ReadonlySet<string>,
): Map<string, { readonly moduleId: string; readonly pkg: string; readonly version: string; readonly desc: IModuleDescription }> {
  const latest = new Map<string, { readonly moduleId: string; readonly pkg: string; readonly version: string; readonly desc: IModuleDescription }>();
  for (const [moduleId, desc] of offers) {
    const parsed = parseTileId(moduleId);
    if (!parsed || parsed.facet !== 'server' || disabledPkgs.has(parsed.pkg)) continue;
    const key = `${parsed.pkg}/${parsed.tile}`;
    const prev = latest.get(key);
    if (!prev || compareVersions(parsed.version, prev.version) > 0) {
      latest.set(key, { moduleId, pkg: parsed.pkg, version: parsed.version, desc });
    }
  }
  return latest;
}

function isPointDisabled(
  disabledExts: readonly IDisabledExtension[],
  target: { readonly pkg: string; readonly point: string; readonly source: string },
): boolean {
  return disabledExts.some((entry) => entry.kind === 'point'
    && entry.palette === target.pkg
    && entry.name === target.point
    && (!entry.source || entry.source === target.source));
}

/** Finds the latest active server actions across `offers` that declare `provides` containing `point`. */
export function selectExtensionPointCandidates(options: {
  readonly point: string;
  readonly offers: ReadonlyMap<string, IModuleDescription>;
  readonly privateTileHostOf?: ReadonlyMap<string, string>;
  readonly primaryHost?: string;
  readonly disabledDistributions?: readonly string[];
  readonly disabledExtensions?: readonly IDisabledExtension[];
}): IExtensionPointCandidate[] {
  const latestByTile = latestServerOffers(options.offers, new Set(options.disabledDistributions ?? []));
  const disabledExts = options.disabledExtensions ?? [];
  const out: IExtensionPointCandidate[] = [];
  for (const { moduleId, pkg, version, desc } of latestByTile.values()) {
    const source = options.privateTileHostOf?.get(moduleId) ?? options.primaryHost ?? PRIMARY_TILE_HOST;
    if (isPointDisabled(disabledExts, { pkg, point: options.point, source })) continue;
    for (const action of desc.actions) {
      if (!action.stream && action.provides?.includes(options.point)) {
        out.push({ moduleId, palette: pkg, version, source, action });
      }
    }
  }
  out.sort((a, b) => a.palette.localeCompare(b.palette) || a.moduleId.localeCompare(b.moduleId) || a.action.name.localeCompare(b.action.name));
  return out;
}

async function parseProviderReply(
  candidate: IExtensionPointCandidate,
  response: Response,
  maxBytes?: number,
): Promise<IExtensionPointItem | null> {
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    return null;
  }
  const body: unknown = maxBytes
    ? JSON.parse(new TextDecoder().decode(await readCapped(response, maxBytes)))
    : await response.json().catch(() => null);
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

export async function runSingleProvider(
  candidate: IExtensionPointCandidate,
  options: {
    readonly baseRequest: Request;
    readonly input: unknown;
    readonly timeoutMs: number;
    readonly maxBytes?: number;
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
      options.invoke(actionRequest).then((response) => parseProviderReply(candidate, response, options.maxBytes)).then((reply) => ({ timedOut: false as const, reply })),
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
    return raced.reply;
  } catch (caught) {
    // fallback: isolate per-provider runtime error from other providers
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

/**
 * Fallback `POST /api/server-action/extension-point` handler directly inside `FactoryGate`
 * (used by `dev-runtime` and standalone `FactoryGate` tests without `host-platform`).
 */
export async function serveExtensionPointInGate(
  deps: IGateDeps,
  options: {
    readonly request: Request;
    readonly site: ISiteAsked;
    readonly invoke: (actionRequest: Request) => Promise<Response>;
    readonly timeoutMs?: number;
  },
): Promise<Response> {
  if (options.request.method !== 'POST') {
    return jsonErrorResponse(405, { code: 'METHOD_NOT_ALLOWED', message: 'POST required' });
  }
  const body = await options.request.json().catch(() => null) as { point?: unknown; input?: unknown } | null;
  if (!body || !isValidExtensionName(body.point)) {
    return jsonErrorResponse(400, { code: 'INVALID_EXTENSION_POINT', message: 'Expected a valid namespaced extension point' });
  }
  const snap = await deps.knowledge.tileDescriptorFor({
    manager: options.site.manager,
    registry: options.site.registry,
    selector: options.site.selector,
    epoch: options.site.epoch,
    override: options.site.override,
    neededVersions: new Map(),
  });
  if (!snap) return jsonErrorResponse(503, { code: 'CATALOG_UNREADABLE', message: 'The catalogs did not answer' });
  const candidates = selectExtensionPointCandidates({
    point: body.point,
    offers: snap.offers ?? new Map(),
    privateTileHostOf: snap.privateTileHostOf,
    primaryHost: snap.sources?.[0]?.key ?? PRIMARY_TILE_HOST,
    disabledDistributions: disabledDistributionsOf(options.request.headers),
    disabledExtensions: disabledExtensionsOf(options.request.headers),
  });
  const settled = await Promise.all(candidates.map((candidate) => runSingleProvider(candidate, {
    baseRequest: options.request,
    input: body.input,
    timeoutMs: options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
    invoke: options.invoke,
  })));
  const results = settled.filter((item): item is IExtensionPointItem => item !== null);
  return Response.json({ point: body.point, results }, { headers: { 'cache-control': 'no-store' } });
}
