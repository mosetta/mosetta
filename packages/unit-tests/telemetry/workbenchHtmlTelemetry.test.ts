import { describe, expect, it, vi } from 'vitest';
import type { IStoreConnector } from '../../stores/src/stores';
import { TRACE_ID_HEADER, TraceIdGenerator } from '@mosetta/telemetry-core';
import type { ITelemetryEvent } from '@mosetta/telemetry-core';
import { serveHost } from '../../host-platform/src/host';
import type { IHostConfig, IHostTelemetry } from '../../host-platform/src/host';
import { HostWorkbenchTrace } from '../../host-platform/src/host/hostActionTelemetry';
import { FactoryGate } from '../../server/src/FactoryGate';
import { sriOf } from '../../server/src/factory/shared';
import { artifactPath } from '../../server/src/router/closure';
import type { IWorkerCode, IWorkerLoader } from '../../server/src/types';
import { firstParty, hostIdentityFixture } from '../platform/hostIdentityFixture';

const ORIGIN_A = 'https://acme.mosetta.app';
const ORIGIN_B = 'https://beta.mosetta.app';
const EDITOR_VER = '0.0.177';

interface IWorkbenchHtmlFixture {
  readonly projectId: string;
  readonly otherProjectId: string;
  readonly cookie: string;
  readonly cookieB: string;
  readonly outsiderCookie: string;
  readonly events: ITelemetryEvent[];
  readonly emitCalls: number[];
  readonly flushCalls: () => number;
  readonly setMode: (next: { readonly status?: number; readonly decision?: string | null }) => void;
  readonly serve: (
    path: string,
    options?: {
      readonly method?: string;
      readonly headers?: Record<string, string>;
      readonly telemetry?: IHostTelemetry | null;
      readonly projectId?: string;
      readonly origin?: string;
      readonly awaitBackground?: boolean;
      readonly overrideCallerProjectId?: string;
    },
  ) => Promise<{ readonly response: Response; readonly waitUntilCount: number }>;
}

async function createWorkbenchHtmlFixture(): Promise<IWorkbenchHtmlFixture> {
  const identity = await hostIdentityFixture();
  const projectId = identity.acme.id;
  const otherProjectId = identity.cabinet.id;
  const cookie = await identity.cookie(identity.octocat, ORIGIN_A);
  const cookieB = await identity.cookie(identity.octocat, ORIGIN_B);
  const outsiderCookie = await identity.cookie(identity.bob, ORIGIN_A);

  const pubOrigin = 'https://code.test/pub/';
  const privOrigin = 'https://code.test/priv/';
  const contentOrigin = 'https://content.test/';

  const files = new Map<string, { body: string; etag: string; cacheControl?: string }>();

  const ssrId = `@mosetta/editor@${EDITOR_VER}/page/ssr`;
  const ssrCode = 'export default { async fetch() { return new Response("ok"); } };';
  const ssrIntegrity = await sriOf(ssrCode);
  const ssrPath = artifactPath(ssrId);
  files.set(`${privOrigin}${ssrPath}`, { body: ssrCode, etag: '"ssr-1"', cacheControl: 'public, max-age=31536000, immutable' });

  const compId = `@mosetta/editor@${EDITOR_VER}/page/component`;
  const compCode = 'export default function factory(_r, e) { e.Component = () => "wb"; }';
  const compIntegrity = await sriOf(compCode);
  const compPath = artifactPath(compId);
  files.set(`${pubOrigin}${compPath}`, { body: compCode, etag: '"comp-1"', cacheControl: 'public, max-age=31536000, immutable' });

  files.set(`${pubOrigin}@mosetta/editor@${EDITOR_VER}/manifest.json`, {
    body: JSON.stringify({
      version: 1, pkg: '@mosetta/editor', release: EDITOR_VER,
      entities: [{ id: compId, reference: { namespace: '@mosetta/editor', name: 'page', version: EDITOR_VER, type: 'component' }, file: compPath, integrity: compIntegrity, assets: [], dependencies: [] }],
    }),
    etag: '"pub-rel-1"',
  });
  files.set(`${privOrigin}@mosetta/editor@${EDITOR_VER}/manifest.json`, {
    body: JSON.stringify({
      version: 1, pkg: '@mosetta/editor', release: EDITOR_VER,
      entities: [{ id: ssrId, reference: { namespace: '@mosetta/editor', name: 'page', version: EDITOR_VER, type: 'ssr' }, file: ssrPath, integrity: ssrIntegrity, assets: [], dependencies: [] }],
    }),
    etag: '"priv-rel-1"',
  });
  const indexBody = JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: EDITOR_VER, versions: [EDITOR_VER] } } });
  files.set(`${pubOrigin}index.json`, { body: indexBody, etag: '"idx-pub-1"' });
  files.set(`${privOrigin}index.json`, { body: indexBody, etag: '"idx-priv-1"' });

  const makePageDoc = (id: string, pattern: string) => ({
    id, ssr: true, reference: `@mosetta/editor@${EDITOR_VER}/page`, pattern,
    settings: { title: `editor-content-secret-marker-${id}` }, children: [],
  });
  files.set(`${contentOrigin}pages/workbench/versions/1.json`, { body: JSON.stringify(makePageDoc('workbench', '/workbench')), etag: '"p-wb"' });
  files.set(`${contentOrigin}pages/workbench-pages/versions/1.json`, { body: JSON.stringify(makePageDoc('workbench-pages', '/workbench/pages')), etag: '"p-wbp"' });
  files.set(`${contentOrigin}pages/workbench-settings/versions/1.json`, { body: JSON.stringify(makePageDoc('workbench-settings', '/workbench/settings')), etag: '"p-wbs"' });
  files.set(`${contentOrigin}pages/workbench-secret/versions/1.json`, { body: JSON.stringify(makePageDoc('secret-page-name', '/workbench/pages/secret-page-name')), etag: '"p-sec"' });

  files.set(`${contentOrigin}manifest.json`, {
    body: JSON.stringify({
      version: 1, revision: 1, generation: 'gen-1', config: { namespace: '@acme/site' }, icon: null,
      routes: [
        { pattern: '/workbench', name: 'workbench', rev: 1, blob: 'pages/workbench/versions/1.json', private: true },
        { pattern: '/workbench/pages', name: 'workbench-pages', rev: 1, blob: 'pages/workbench-pages/versions/1.json', private: true },
        { pattern: '/workbench/settings', name: 'workbench-settings', rev: 1, blob: 'pages/workbench-settings/versions/1.json', private: true },
        { pattern: '/workbench/pages/secret-page-name', name: 'secret-page-name', rev: 1, blob: 'pages/workbench-secret/versions/1.json', private: true },
      ],
      gone: [], prefabs: {},
      roots: {
        v: 1,
        pages: {
          workbench: { root: `@mosetta/editor@${EDITOR_VER}/page`, refs: [`@mosetta/editor@${EDITOR_VER}/page`], private: true },
          'workbench-pages': { root: `@mosetta/editor@${EDITOR_VER}/page`, refs: [`@mosetta/editor@${EDITOR_VER}/page`], private: true },
          'workbench-settings': { root: `@mosetta/editor@${EDITOR_VER}/page`, refs: [`@mosetta/editor@${EDITOR_VER}/page`], private: true },
          'secret-page-name': { root: `@mosetta/editor@${EDITOR_VER}/page`, refs: [`@mosetta/editor@${EDITOR_VER}/page`], private: true },
        },
        prefabs: {},
      },
    }),
    etag: '"manifest-1"',
  });

  const fetchImpl: typeof fetch = (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const entry = files.get(`${url.origin}${url.pathname}`);
    if (!entry) return Promise.resolve(new Response(null, { status: 404 }));
    if (req.headers.get('if-none-match') === entry.etag) return Promise.resolve(new Response(null, { status: 304, headers: { etag: entry.etag } }));
    return Promise.resolve(new Response(entry.body, {
      status: 200,
      headers: { 'content-type': url.pathname.endsWith('.json') ? 'application/json' : 'application/javascript', etag: entry.etag },
    }));
  };

  let mode: { status: number; decision: string | null } = { status: 200, decision: null };
  const decisions = new WeakMap<Request, string>();

  const loader: IWorkerLoader = {
    get(_name, factory) {
      let compiled: Promise<IWorkerCode> | null = null;
      return {
        getEntrypoint: () => ({
          fetch: async (req: Request) => {
            compiled ??= Promise.resolve().then(factory);
            await compiled;
            if (mode.decision) decisions.set(req, mode.decision);
            if (mode.status === 503) {
              return new Response('Worker capacity unavailable', {
                status: 503,
                headers: { 'retry-after': '1', 'cache-control': 'no-store' },
              });
            }
            if (mode.status === 401 || mode.status === 403) {
              return new Response('Denied', { status: mode.status });
            }
            return new Response('<!doctype html><html><body><div id="wb">editor-content-secret-marker</div></body></html>', {
              status: mode.status,
              headers: {
                'content-type': 'text/html; charset=utf-8',
                'x-mosetta-matched-route': new URL(req.url).pathname,
                'x-mosetta-matched-page': 'workbench-secret-page-id',
                'server-timing': 'render;dur=42;desc="timing-desc-secret-marker"',
              },
            });
          },
        }),
      };
    },
    takeAdmission(req: Request): string | undefined {
      const reason = decisions.get(req);
      decisions.delete(req);
      return reason;
    },
  };

  const providers: readonly IStoreConnector[] = [
    { name: 'pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: pubOrigin } },
    { name: 'priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: privOrigin } },
    { name: 'content', store: 'content', intent: 'read', connector: { transport: 'web', url: contentOrigin } },
  ];
  const gate = new FactoryGate(loader, pubOrigin, fetchImpl, providers);

  const events: ITelemetryEvent[] = [];
  const emitCalls: number[] = [];
  let flushes = 0;
  const defaultTelemetry: IHostTelemetry = {
    sink: {
      emit: (batch) => {
        emitCalls.push(batch.length);
        events.push(...batch);
      },
      flush: () => {
        flushes += 1;
        return Promise.resolve();
      },
    },
    tokenSecret: 'workbench-html-telemetry-secret',
  };

  return {
    projectId,
    otherProjectId,
    cookie,
    cookieB,
    outsiderCookie,
    events,
    emitCalls,
    flushCalls: () => flushes,
    setMode: (next) => {
      mode = { status: next.status ?? 200, decision: next.decision === undefined ? null : next.decision };
    },
    serve: async (path, options = {}) => {
      const targetOrigin = options.origin ?? ORIGIN_A;
      const targetProjectId = options.projectId ?? projectId;
      const request = new Request(targetOrigin + path, {
        method: options.method ?? 'GET',
        headers: options.headers,
      });
      const baseAdapter = identity.adapter(request, targetProjectId);
      const adapter: IHostConfig['identity'] = options.overrideCallerProjectId
        ? {
          caller: async () => {
            const c = await baseAdapter.caller();
            return c ? { ...c, current: { ...c.current, projectId: options.overrideCallerProjectId! } } : null;
          },
          inward: (req) => baseAdapter.inward(req),
          browserSession: () => baseAdapter.browserSession(),
          interactive: () => baseAdapter.interactive(),
        }
        : baseAdapter;
      const config: IHostConfig = {
        telemetry: options.telemetry === undefined ? defaultTelemetry : options.telemetry,
        projectId: targetProjectId,
        publicOrigin: targetOrigin,
        providers: [],
        providerOrigin: pubOrigin,
        sessionSecret: null,
        authOrigin: null,
        people: new Map(),
        scopeIds: ['common'],
        editPages: ['/workbench'],
        loader: null,
        translator: null,
        platformDomain: null,
        identity: adapter,
      };
      const pending: Promise<unknown>[] = [];
      const response = await serveHost(request, config, gate, {
        waitUntil: (work) => {
          pending.push(work);
        },
      });
      if (options.awaitBackground !== false) await Promise.all(pending);
      return { response, waitUntilCount: pending.length };
    },
  };
}

describe('HTML Workbench failure and render tracing', () => {
  it.each(['/workbench', '/workbench/pages'])('renders 200 HTML normally for %s with private,no-store and single trace emission', async (path) => {
    const fx = await createWorkbenchHtmlFixture();
    const spoofedTrace = TraceIdGenerator.newTraceId();
    const { response } = await fx.serve(`${path}?secret=query-secret-marker`, {
      headers: {
        ...firstParty(fx.cookie),
        accept: 'text/html',
        [TRACE_ID_HEADER]: spoofedTrace,
        'x-custom-secret': 'header-secret-marker',
      },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const html = await response.text();
    expect(html).toContain('editor-content-secret-marker');
    expect(html).not.toContain('mosettaTelemetry');

    const traceId = response.headers.get(TRACE_ID_HEADER);
    expect(traceId).toBeTruthy();
    expect(traceId).not.toBe(spoofedTrace);

    expect(fx.emitCalls).toEqual([1]);
    expect(fx.flushCalls()).toBe(1);
    expect(fx.events).toHaveLength(1);
    expect(fx.events[0]).toMatchObject({
      projectId: fx.projectId,
      traceId,
      stage: 'ssr',
      name: 'workbench.page.end',
      statusCode: 200,
      level: 'info',
      path: '',
      route: '',
      pageId: '',
      visitorHash: '',
      attrs: {},
    });
    expect(fx.events[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(fx.events)).not.toMatch(
      /workbench\/pages|query-secret-marker|header-secret-marker|editor-content-secret-marker|timing-desc-secret-marker|workbench-secret-page-id|octocat|mosetta-session|workbench-html-telemetry-secret/,
    );
  });

  it.each([
    ['/workbench', 'site-busy'],
    ['/workbench', 'system-busy'],
    ['/workbench/pages', 'site-busy'],
    ['/workbench/pages', 'system-busy'],
    ['/workbench', 'warm-busy'],
    ['/workbench/pages', 'pool-busy'],
  ] as const)('records status, duration, and worker.admission on 503 for %s (%s) in one trace without leaking headers', async (path, reason) => {
    const fx = await createWorkbenchHtmlFixture();
    fx.setMode({ status: 503, decision: reason });

    const { response } = await fx.serve(`${path}?secret=query-secret-marker`, {
      headers: { ...firstParty(fx.cookie), accept: 'text/html' },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).toBe('Worker capacity unavailable');
    expect([...response.headers.values()].join(' ')).not.toContain(reason);

    const traceId = response.headers.get(TRACE_ID_HEADER);
    expect(traceId).toBeTruthy();

    expect(fx.emitCalls).toEqual([2]);
    expect(fx.flushCalls()).toBe(1);
    expect(fx.events).toHaveLength(2);
    expect(new Set(fx.events.map((e) => e.traceId))).toEqual(new Set([traceId]));
    expect(new Set(fx.events.map((e) => e.projectId))).toEqual(new Set([fx.projectId]));
    expect(fx.events).toMatchObject([
      { name: 'worker.admission', stage: 'ssr', durationMs: 0, attrs: { reason }, path: '', route: '', pageId: '', visitorHash: '' },
      { name: 'workbench.page.end', stage: 'ssr', statusCode: 503, level: 'error', attrs: {}, path: '', route: '', pageId: '', visitorHash: '' },
    ]);
    expect(fx.events[1].durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(fx.events)).not.toMatch(/\/workbench|query-secret-marker|octocat|mosetta-session|workbench-html-telemetry-secret/);
  });

  it('drops unlisted worker decision labels', async () => {
    const fx = await createWorkbenchHtmlFixture();
    fx.setMode({ status: 503, decision: 'private-worker-key-secret' });

    const { response } = await fx.serve('/workbench', { headers: { ...firstParty(fx.cookie), accept: 'text/html' } });
    expect(response.status).toBe(503);
    expect(fx.events.map((e) => e.name)).toEqual(['workbench.page.end']);
    expect(JSON.stringify(fx.events)).not.toContain('private-worker-key-secret');
  });

  it('emits nothing for unauthenticated, outsider, mismatched-project, non-GET, or non-allowlisted paths', async () => {
    const fx = await createWorkbenchHtmlFixture();
    fx.setMode({ status: 503, decision: 'site-busy' });

    const guestHtml = await fx.serve('/workbench', { headers: { accept: 'text/html' } });
    expect(guestHtml.response.status).toBe(302);

    const guestApi = await fx.serve('/workbench/pages');
    expect(guestApi.response.status).toBe(401);

    const outsider = await fx.serve('/workbench', { headers: { ...firstParty(fx.outsiderCookie), accept: 'text/html' } });
    expect(outsider.response.status).toBe(403);

    const mismatched = await fx.serve('/workbench', {
      headers: { ...firstParty(fx.cookie), accept: 'text/html' },
      overrideCallerProjectId: fx.otherProjectId,
    });
    expect(mismatched.response.status).toBe(503);

    const headReq = await fx.serve('/workbench', { method: 'HEAD', headers: firstParty(fx.cookie) });
    expect(headReq.response.status).toBe(503);

    const settings = await fx.serve('/workbench/settings', { headers: { ...firstParty(fx.cookie), accept: 'text/html' } });
    expect(settings.response.status).toBe(503);

    const subPage = await fx.serve('/workbench/pages/secret-page-name', { headers: { ...firstParty(fx.cookie), accept: 'text/html' } });
    expect(subPage.response.status).toBe(503);

    fx.setMode({ status: 403, decision: 'site-busy' });
    const runnerDenied = await fx.serve('/workbench', { headers: { ...firstParty(fx.cookie), accept: 'text/html' } });
    expect(runnerDenied.response.status).toBe(403);

    expect(fx.events).toEqual([]);
    expect(fx.emitCalls).toEqual([]);
    expect(fx.flushCalls()).toBe(0);
  });

  it('binds traces strictly to each project with no cross-project leakage', async () => {
    const fx = await createWorkbenchHtmlFixture();

    fx.setMode({ status: 503, decision: 'site-busy' });
    const resA = await fx.serve('/workbench', { headers: { ...firstParty(fx.cookie), accept: 'text/html' }, projectId: fx.projectId, origin: ORIGIN_A });

    fx.setMode({ status: 503, decision: 'system-busy' });
    const resB = await fx.serve('/workbench/pages', { headers: { ...firstParty(fx.cookieB), accept: 'text/html' }, projectId: fx.otherProjectId, origin: ORIGIN_B });

    const traceA = resA.response.headers.get(TRACE_ID_HEADER);
    const traceB = resB.response.headers.get(TRACE_ID_HEADER);
    expect(traceA).toBeTruthy();
    expect(traceB).toBeTruthy();
    expect(traceA).not.toBe(traceB);

    const eventsA = fx.events.filter((e) => e.traceId === traceA);
    const eventsB = fx.events.filter((e) => e.traceId === traceB);
    expect(eventsA.every((e) => e.projectId === fx.projectId)).toBe(true);
    expect(eventsB.every((e) => e.projectId === fx.otherProjectId)).toBe(true);
    expect(eventsA.find((e) => e.name === 'worker.admission')?.attrs).toEqual({ reason: 'site-busy' });
    expect(eventsB.find((e) => e.name === 'worker.admission')?.attrs).toEqual({ reason: 'system-busy' });
  });

  it('has no collector dependency on the critical path (disabled, throwing emit, slow or rejecting flush)', async () => {
    const fx = await createWorkbenchHtmlFixture();

    const disabled = await fx.serve('/workbench', { headers: { ...firstParty(fx.cookie), accept: 'text/html' }, telemetry: null });
    expect(disabled.response.status).toBe(200);
    expect(disabled.response.headers.get('cache-control')).toBe('private, no-store');

    const throwingSink = {
      emit: vi.fn(() => {
        throw new Error('collector down');
      }),
    };
    fx.setMode({ status: 503, decision: 'site-busy' });
    const failedEmit = await fx.serve('/workbench', {
      headers: { ...firstParty(fx.cookie), accept: 'text/html' },
      telemetry: { sink: throwingSink },
    });
    expect(failedEmit.response.status).toBe(503);
    expect(failedEmit.response.headers.get('cache-control')).toBe('private, no-store');
    expect(throwingSink.emit).toHaveBeenCalledTimes(1);

    let resolveFlush: (() => void) | undefined;
    const hangingFlush = new Promise<void>((resolve) => {
      resolveFlush = resolve;
    });
    const slowSink = { emit: vi.fn(), flush: vi.fn(() => hangingFlush) };
    fx.setMode({ status: 200, decision: null });
    const started = Date.now();
    const slow = await fx.serve('/workbench/pages', {
      headers: { ...firstParty(fx.cookie), accept: 'text/html' },
      telemetry: { sink: slowSink },
      awaitBackground: false,
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(slow.response.status).toBe(200);
    expect(slow.waitUntilCount).toBe(1);
    expect(slowSink.flush).toHaveBeenCalledTimes(1);
    resolveFlush?.();

    const rejectingSink = { emit: vi.fn(), flush: vi.fn(() => Promise.reject(new Error('collector timeout'))) };
    const rejected = await fx.serve('/workbench', {
      headers: { ...firstParty(fx.cookie), accept: 'text/html' },
      telemetry: { sink: rejectingSink },
    });
    expect(rejected.response.status).toBe(200);
    expect(rejectingSink.flush).toHaveBeenCalledTimes(1);
  });

  it('never double-emits if finish() is invoked more than once', () => {
    const emit = vi.fn();
    const flush = vi.fn(() => Promise.resolve());
    const trace = new HostWorkbenchTrace({ sink: { emit, flush } }, { projectId: 'proj-1', host: 'acme.mosetta.app' }, Date.now());
    trace.factoryTelemetry.onWorkerDecision?.('site-busy');
    const first = trace.finish(new Response('Worker capacity unavailable', { status: 503 }));
    const second = trace.finish(first);
    expect(second).toBe(first);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });
});
