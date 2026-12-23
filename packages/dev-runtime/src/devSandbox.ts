// Offline palette sandbox HTTP controller and live SSR stage routing.
import type { IBlueprintNode } from '@mosetta/core';
import type { IDevEnv, IDevRuntimeState } from './devServerTypes';
import { CORS } from './devServerTypes';
import { noStoreJson } from './devUtils';
import { buildSandboxCatalog } from './sandbox/sandboxCatalog';
import { renderSandboxShellHtml } from './sandbox/sandboxHtml';
import { resolveDevSandboxMode } from './sandbox/sandboxMode';
import type { IResolveDevSandboxOptions } from './sandbox/sandboxMode';
import {
  buildSandboxStageDocument,
  injectSandboxStageBridge,
  renderClientFallbackStageHtml,
  SANDBOX_STAGE_PATH,
  SandboxStageStore,
} from './sandbox/sandboxStage';
import type { ISandboxStageRecord } from './sandbox/sandboxStage';

export { resolveDevSandboxMode };
export type { IResolveDevSandboxOptions };
export {
  serveSandboxContentObject,
  serveSandboxPublicDoc,
  withSandboxPublishedKeys,
  withSandboxPublishedS3Entries,
} from './sandbox/sandboxVirtualContent';

export const SANDBOX_PREFIX = '/__mosetta_sandbox__/';
const SANDBOX_CATALOG_PATH = '/__mosetta_sandbox__/catalog.json';
const SANDBOX_STAGE_ITEM_PREFIX = '/__mosetta_sandbox__/stage/';
const MAX_STAGE_BODY_BYTES = 256 * 1024;

interface IStagePayload {
  readonly tileRef: string;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly children?: readonly IBlueprintNode[];
  readonly previewTree: { readonly reference?: string; readonly children: readonly IBlueprintNode[] } | null;
  readonly theme: 'light' | 'dark';
}

export function sandboxStagesOf(state: IDevRuntimeState): SandboxStageStore {
  if (!state.sandboxStages) state.sandboxStages = new SandboxStageStore();
  return state.sandboxStages;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function extractPreviewTree(raw: unknown): IStagePayload['previewTree'] {
  if (!isPlainRecord(raw) || !Array.isArray(raw.children)) return null;
  return {
    ...(typeof raw.reference === 'string' ? { reference: raw.reference } : {}),
    children: raw.children as IBlueprintNode[],
  };
}

async function parseStagePayload(request: Request): Promise<IStagePayload | null> {
  const raw = await request.text().catch(() => null);
  if (raw === null || new TextEncoder().encode(raw).byteLength > MAX_STAGE_BODY_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // fallback: invalid JSON body returns 400.
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  const tileRef = typeof parsed.tileRef === 'string' ? parsed.tileRef.trim() : '';
  if (!tileRef) return null;
  return {
    tileRef,
    settings: isPlainRecord(parsed.settings) ? parsed.settings : {},
    children: Array.isArray(parsed.children) ? (parsed.children as IBlueprintNode[]) : undefined,
    previewTree: extractPreviewTree(parsed.previewTree),
    theme: parsed.theme === 'dark' ? 'dark' : 'light',
  };
}

function htmlNoStore(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function resolveStageRecord(
  url: URL,
  env: IDevEnv,
  state: IDevRuntimeState,
): Promise<ISandboxStageRecord | Response> {
  const stages = sandboxStagesOf(state);
  const queryId = url.searchParams.get('id') ?? '';
  const existing = queryId ? stages.activate(queryId) : null;
  if (existing) return existing;

  const queryTheme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light';
  const catalog = await buildSandboxCatalog(env.FILES, env.DEV_APP_ROOT);
  const chosenRef = (url.searchParams.get('tile') ?? '').trim() || catalog.tiles[0]?.ref || '';
  if (!chosenRef) return new Response('No tile available for sandbox stage', { status: 404, headers: CORS });
  if (!catalog.rootRef) return htmlNoStore(renderClientFallbackStageHtml({ tileRef: chosenRef, theme: queryTheme }));
  const doc = buildSandboxStageDocument({ rootRef: catalog.rootRef, tileRef: chosenRef });
  return stages.put(doc, queryTheme);
}

async function renderStageResponse(options: {
  readonly request: Request;
  readonly url: URL;
  readonly env: IDevEnv;
  readonly state: IDevRuntimeState;
  readonly renderLive: (stageRequest: Request, stageUrl: URL) => Promise<Response>;
}): Promise<Response> {
  const { request, url, env, state, renderLive } = options;
  const resolved = await resolveStageRecord(url, env, state);
  if (resolved instanceof Response) return resolved;

  if (!resolved.doc.reference) {
    return htmlNoStore(renderClientFallbackStageHtml({ tileRef: url.searchParams.get('tile') ?? 'tile', theme: resolved.theme }));
  }

  const liveUrl = new URL(url.origin + SANDBOX_STAGE_PATH);
  const response = await renderLive(new Request(liveUrl, { method: 'GET', headers: request.headers }), liveUrl);
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || !contentType.includes('text/html')) return response;

  const headers = new Headers(response.headers);
  headers.set('cache-control', 'no-store');
  return new Response(injectSandboxStageBridge(await response.text(), resolved.theme), { status: response.status, headers });
}

async function buildStageDocForPayload(env: IDevEnv, payload: IStagePayload): Promise<Record<string, unknown>> {
  const catalog = await buildSandboxCatalog(env.FILES, env.DEV_APP_ROOT);
  const rootRef = payload.previewTree?.reference || catalog.rootRef || '';
  return buildSandboxStageDocument({
    rootRef,
    tileRef: payload.tileRef,
    settings: payload.settings,
    children: payload.children,
    previewTree: payload.previewTree,
  });
}

async function handleStageMutation(
  request: Request,
  options: { readonly env: IDevEnv; readonly state: IDevRuntimeState; readonly stageId?: string },
): Promise<Response> {
  const { env, state, stageId } = options;
  const payload = await parseStagePayload(request);
  if (!payload) return noStoreJson(400, { error: 'Invalid sandbox stage payload' });
  const doc = await buildStageDocForPayload(env, payload);
  if (stageId !== undefined) {
    const updated = sandboxStagesOf(state).update(stageId, doc, payload.theme);
    return updated ? noStoreJson(200, { ok: true, stageId: updated.id, rev: updated.rev }) : noStoreJson(404, { error: 'Stage not found' });
  }
  const record = sandboxStagesOf(state).put(doc, payload.theme);
  const stageUrl = `${SANDBOX_STAGE_PATH}?id=${encodeURIComponent(record.id)}&theme=${record.theme}`;
  return noStoreJson(200, { stageId: record.id, rev: record.rev, stageUrl });
}

function isSandboxShellRequest(request: Request, url: URL, reqPath: string): boolean {
  return reqPath === '/'
    && request.method === 'GET'
    && !url.searchParams.has('__mosetta_doc')
    && !url.searchParams.has('previewToken');
}

/** Handles offline palette sandbox shell, catalog, and live SSR stage endpoints when `env.DEV_SANDBOX` is enabled. */
export async function handleDevSandboxRoute(
  request: Request,
  url: URL,
  options: {
    readonly env: IDevEnv;
    readonly state: IDevRuntimeState;
    readonly reqPath: string;
    readonly renderLive: (stageRequest: Request, stageUrl: URL) => Promise<Response>;
  },
): Promise<Response | null> {
  const { env, state, reqPath, renderLive } = options;
  if (!env.DEV_SANDBOX) return null;

  if (isSandboxShellRequest(request, url, reqPath)) {
    const catalog = await buildSandboxCatalog(env.FILES, env.DEV_APP_ROOT);
    return htmlNoStore(renderSandboxShellHtml(catalog.paletteTitle));
  }
  if (reqPath === SANDBOX_CATALOG_PATH && request.method === 'GET') {
    return noStoreJson(200, await buildSandboxCatalog(env.FILES, env.DEV_APP_ROOT));
  }
  if (reqPath === SANDBOX_STAGE_PATH && request.method === 'POST') {
    return handleStageMutation(request, { env, state });
  }
  if (reqPath.startsWith(SANDBOX_STAGE_ITEM_PREFIX) && request.method === 'PUT') {
    return handleStageMutation(request, { env, state, stageId: reqPath.slice(SANDBOX_STAGE_ITEM_PREFIX.length) });
  }
  if (reqPath === SANDBOX_STAGE_PATH && request.method === 'GET') {
    return renderStageResponse({ request, url, env, state, renderLive });
  }
  return null;
}
