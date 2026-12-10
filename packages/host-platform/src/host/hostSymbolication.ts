import { StoreConnectors, tileHostsOf } from '@mosetta/stores';
import type { IStoreConnector } from '@mosetta/stores';
import type {
  ISymbolicateRequestItem,
  ISymbolicateResponseItem,
  ISymbolicatedStack,
  ISymbolicatedStackRecord,
  ITelemetryEvent,
} from '@mosetta/telemetry';
import { SYMBOLICATE_SECRET_HEADER } from '@mosetta/telemetry/ingest';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { computeStackHash, SourceMapSymbolicator } from '@mosetta/telemetry/symbolicate';

export { SYMBOLICATE_SECRET_HEADER };

export interface ISymbolicateOnReadOptions {
  readonly events: readonly ITelemetryEvent[];
  readonly projectId: string;
  readonly providers?: readonly IStoreConnector[];
  readonly fetchImpl?: typeof fetch;
  /** Strictly true only when caller has verified code-read permission (`code.edit` / `code.release`) on this project. */
  readonly canReadCode: boolean;
  readonly reader?: ITelemetryReader | null;
}

export interface IInternalSymbolicateOptions {
  readonly secret: string | undefined;
  /** Reads a private `.map` JSON string strictly within the specified project's private code bucket. */
  readonly readProjectMap: (projectId: string, artifactMapKey: string) => Promise<string | null>;
}

const MIN_SECRET_LEN = 24;
const MAX_BATCH_ITEMS = 50;
const MAX_CACHED_PROJECTS = 32;
const encoder = new TextEncoder();

// Per-isolate LRU cache of project-scoped symbolicators (stores only parsed immutable .map objects, never request promises).
const projectSymbolicators = new Map<string, SourceMapSymbolicator>();

function constantTimeEqual(a: string, b: string): boolean {
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Creates a strict private-code `.map` reader scoped exclusively to one project's store connectors. */
export function createProjectMapReader(
  providers: readonly IStoreConnector[] | undefined,
  fetchImpl?: typeof fetch,
): (artifactMapKey: string) => Promise<string | null> {
  const privateProviders = (providers ?? []).filter((p) => p.store === 'private-code');
  const hosts = tileHostsOf(privateProviders);
  if (hosts.length === 0) return () => Promise.resolve(null);
  const stores = new StoreConnectors(privateProviders, fetchImpl);
  return async (artifactMapKey: string): Promise<string | null> => {
    for (const host of hosts) {
      const handle = stores.pickIn(host, 'private-code', 'get');
      if (!handle) continue;
      try {
        const res = await handle.get(artifactMapKey);
        if (res.ok) return await res.text();
        await res.arrayBuffer().catch(() => undefined);
      } catch {
        // safe: unreachable private store host falls through to next host or missing_map
      }
    }
    return null;
  };
}

function getSymbolicator(projectId: string, readMap: (key: string) => Promise<string | null>): SourceMapSymbolicator {
  const existing = projectSymbolicators.get(projectId);
  if (existing) {
    projectSymbolicators.delete(projectId);
    projectSymbolicators.set(projectId, existing);
    return existing;
  }
  const created = new SourceMapSymbolicator({ readMap });
  if (projectSymbolicators.size >= MAX_CACHED_PROJECTS) {
    const oldest = projectSymbolicators.keys().next().value;
    if (oldest !== undefined) projectSymbolicators.delete(oldest);
  }
  projectSymbolicators.set(projectId, created);
  return created;
}

function stripSourceContext(sym: ISymbolicatedStack): ISymbolicatedStack {
  if (!sym.sourceContext) return sym;
  const { sourceContext: _omitted, ...rest } = sym;
  return rest;
}

/**
 * On-read hybrid symbolication:
 * - Fresh error stacks missing from ClickHouse are symbolicated immediately with write-through INSERT (without sourcesContent).
 * - Authorized readers (`canReadCode === true`) receive 3-5 lines of `sourceContext` strictly on-read.
 * - Readers without code permission never receive `sourceContext`.
 */
async function applyExistingSymbolication(options: {
  readonly ev: ITelemetryEvent;
  readonly rawStack: string;
  readonly stackHash: string;
  readonly canReadCode: boolean;
  readonly symbolicator: SourceMapSymbolicator;
}): Promise<ITelemetryEvent> {
  const { ev, rawStack, stackHash, canReadCode, symbolicator } = options;
  const existing = ev.symbolicated!;
  if (!canReadCode) {
    return { ...ev, stackHash, symbolicated: stripSourceContext(existing) };
  }
  const needsContext = !existing.sourceContext && (existing.status === 'ok' || existing.status === 'partial');
  if (!needsContext) return { ...ev, stackHash };
  const enriched = await symbolicator.symbolicate({
    rawStack,
    stackHash,
    tileBrand: ev.tileBrand,
    tileName: ev.tileName,
    tileVersion: ev.tileVersion,
    tileSide: ev.tileSide,
    includeSourceContext: true,
  });
  return {
    ...ev,
    stackHash,
    symbolicated: enriched.sourceContext ? { ...existing, sourceContext: enriched.sourceContext } : existing,
  };
}

function parseSymbolicateItem(raw: unknown): ISymbolicateRequestItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Partial<ISymbolicateRequestItem>;
  if (typeof item.projectId !== 'string' || !item.projectId) return null;
  if (typeof item.stackHash !== 'string' || !item.stackHash) return null;
  if (typeof item.rawStack !== 'string') return null;
  return item as ISymbolicateRequestItem;
}

export async function symbolicateEventsOnRead(options: ISymbolicateOnReadOptions): Promise<readonly ITelemetryEvent[]> {
  const { events, projectId, providers, fetchImpl, canReadCode, reader } = options;
  const hasAnyStack = events.some((ev) => typeof ev.attrs.stack === 'string' && ev.attrs.stack.trim().length > 0);
  if (!hasAnyStack) return events;

  const symbolicator = new SourceMapSymbolicator({ readMap: createProjectMapReader(providers, fetchImpl) });
  const writeThrough: ISymbolicatedStackRecord[] = [];
  const seenWriteThrough = new Set<string>();
  const out: ITelemetryEvent[] = [];

  for (const ev of events) {
    const rawStack = typeof ev.attrs.stack === 'string' ? ev.attrs.stack.trim() : '';
    if (!rawStack) {
      out.push(ev);
      continue;
    }
    const stackHash = ev.stackHash ?? computeStackHash({
      tileBrand: ev.tileBrand,
      tileName: ev.tileName,
      tileVersion: ev.tileVersion,
      tileSide: ev.tileSide,
      rawStack,
    });
    if (ev.symbolicated) {
      out.push(await applyExistingSymbolication({ ev, rawStack, stackHash, canReadCode, symbolicator }));
      continue;
    }

    const resolved = await symbolicator.symbolicate({
      rawStack,
      stackHash,
      tileBrand: ev.tileBrand,
      tileName: ev.tileName,
      tileVersion: ev.tileVersion,
      tileSide: ev.tileSide,
      includeSourceContext: canReadCode,
    });
    if (!seenWriteThrough.has(stackHash)) {
      seenWriteThrough.add(stackHash);
      writeThrough.push({
        projectId,
        stackHash,
        tileBrand: ev.tileBrand,
        tileName: ev.tileName,
        tileVersion: ev.tileVersion,
        tileSide: ev.tileSide,
        resolvedStack: resolved.resolvedStack,
        topFile: resolved.topFile,
        topLine: resolved.topLine,
        topCol: resolved.topCol,
        topFunction: resolved.topFunction,
        status: resolved.status,
        symbolicatedAt: resolved.symbolicatedAt,
      });
    }
    out.push({
      ...ev,
      stackHash,
      symbolicated: canReadCode ? resolved : stripSourceContext(resolved),
    });
  }

  if (writeThrough.length > 0 && reader?.putSymbolicated) {
    await reader.putSymbolicated(writeThrough);
  }
  return out;
}

/**
 * Internal service endpoint (`POST /v1/internal/symbolicate`) called by Node telemetry-ingest.
 * Guarded by `SYMBOLICATE_SECRET`; never exposes `sourcesContent` and strictly isolates per-project `.map` reads.
 */
export async function handleInternalSymbolicate(
  request: Request,
  options: IInternalSymbolicateOptions,
): Promise<Response> {
  const secret = options.secret?.trim() ?? '';
  if (secret.length < MIN_SECRET_LEN) {
    return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  if (request.method !== 'POST') {
    return Response.json({ error: { code: 'METHOD_NOT_ALLOWED' } }, { status: 405, headers: { allow: 'POST', 'cache-control': 'no-store' } });
  }
  const provided = request.headers.get(SYMBOLICATE_SECRET_HEADER)?.trim() ?? '';
  if (!provided || !constantTimeEqual(provided, secret)) {
    return Response.json({ error: { code: 'FORBIDDEN' } }, { status: 403, headers: { 'cache-control': 'no-store' } });
  }
  let body: { readonly items?: unknown };
  try {
    body = (await request.json()) as { readonly items?: unknown };
  } catch {
    // safe: invalid JSON returns 400
    return Response.json({ error: { code: 'INVALID_JSON' } }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
  const rawItems = Array.isArray(body?.items) ? body.items.slice(0, MAX_BATCH_ITEMS) : [];
  const results: ISymbolicateResponseItem[] = [];
  for (const raw of rawItems) {
    const item = parseSymbolicateItem(raw);
    if (!item) continue;
    const sym = getSymbolicator(item.projectId, (mapKey) => options.readProjectMap(item.projectId, mapKey));
    const resolved = await sym.symbolicate({
      rawStack: item.rawStack,
      stackHash: item.stackHash,
      tileBrand: item.tileBrand,
      tileName: item.tileName,
      tileVersion: item.tileVersion,
      tileSide: item.tileSide,
      includeSourceContext: false,
    });
    results.push({
      projectId: item.projectId,
      stackHash: item.stackHash,
      resolvedStack: resolved.resolvedStack,
      topFile: resolved.topFile,
      topLine: resolved.topLine,
      topCol: resolved.topCol,
      topFunction: resolved.topFunction,
      status: resolved.status,
    });
  }
  return Response.json({ results }, { status: 200, headers: { 'cache-control': 'no-store' } });
}
