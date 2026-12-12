import { TelemetrySanitizer } from '@mosetta/telemetry';
import { TELEMETRY_MANAGE_PERMISSION, telemetryAlertMatches } from '@mosetta/telemetry/management';
import type { TTelemetryAlertOperator } from '@mosetta/telemetry/management';
import { MemoryTelemetryStore } from '@mosetta/telemetry/memory';
import { TelemetryQueryParser } from '@mosetta/telemetry/query';
import type { ITelemetryMqlBatchRequest, ITelemetryMqlBatchResult } from '@mosetta/telemetry/query';
import type { ITelemetryReader } from '@mosetta/telemetry/remote';
import { describe, expect, it, vi } from 'vitest';
import { d1Like, migrated } from '../../tenancy/test/sqlite';
import { tryHostEditorDoor } from '../src/host/hostDoors';
import type { IHostConfig } from '../src/host/hostConfigTypes';
import { TELEMETRY_PATH } from '../src/host/hostTelemetry';
import { handleHostTelemetry } from '../src/host/hostTelemetryHandler';
import { TelemetryAlertEvaluation } from '../src/host/telemetry/telemetryAlertEvaluation';
import { telemetryManagementOf } from '../src/host/telemetry/telemetryManagement';

const SITE = 'https://project.example';
const QUERY = TELEMETRY_PATH + '/query';

function request(path: string, method = 'GET', body?: unknown, headers?: HeadersInit): Request {
  return new Request(SITE + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

function setup() {
  const sqlite = migrated();
  for (const id of ['one', 'two']) {
    sqlite.prepare(`INSERT INTO projects(id, subdomain, status, mode, storage_prefix, created_at)
      VALUES (?, ?, 'active', 'shared', ?, '2026-12-12T00:00:00Z')`).run(id, id, `projects/${id}`);
  }
  return { stores: telemetryManagementOf(d1Like(sqlite))!, close: () => sqlite.close() };
}

function mockReader(queryBatch = vi.fn<(request: ITelemetryMqlBatchRequest) => Promise<ITelemetryMqlBatchResult>>()) {
  return { query: vi.fn(), aggregate: vi.fn(), pipeline: vi.fn(), queryBatch } satisfies ITelemetryReader;
}

describe('project telemetry POST query', () => {
  it('uses the project on the host for one batch, with dataset responses and per-item errors', async () => {
    const reader = new MemoryTelemetryStore();
    const res = await handleHostTelemetry(request(QUERY, 'POST', {
      projectId: 'other',
      queries: [
        { id: 'compare', q: '| stats count | compare prev' },
        { id: 'funnel', q: '| funnel (event=start) -> (event=done)' },
        { id: 'bad', q: 'route=' },
      ],
    }), 'test-project', reader);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      results: [
        { id: 'compare', dataset: { kind: 'kpi', rows: [{ count: 0 }] } },
        { id: 'funnel', dataset: { kind: 'funnel' } },
        { id: 'bad', error: { code: 'INVALID_QUERY' } },
      ],
    });
    const isolatedReader = mockReader(vi.fn().mockResolvedValue({ results: [] }));
    await handleHostTelemetry(request(QUERY, 'POST', {
      projectId: 'other',
      queries: [{ id: 'health', q: '| stats count', projectId: 'other' }],
    }), 'test-project', isolatedReader);
    expect(isolatedReader.queryBatch).toHaveBeenCalledExactlyOnceWith({
      projectId: 'test-project', queries: [{ id: 'health', q: '| stats count' }],
    });
  });

  it('bounds invalid envelopes and maps a single query limit to HTTP 422', async () => {
    const reader = mockReader(vi.fn().mockResolvedValue({
      results: [{ id: 'query', error: { code: 'QUERY_LIMIT_EXCEEDED', message: 'Query exceeded resource limits' } }],
    }));
    expect((await handleHostTelemetry(request(QUERY, 'POST', { q: '| count' }), 'one', reader)).status).toBe(422);
    expect((await handleHostTelemetry(request(QUERY, 'POST', { queries: Array.from({ length: 13 }, (_, id) => ({ id: String(id), q: '' })) }), 'one', reader)).status).toBe(400);
    expect((await handleHostTelemetry(request(QUERY, 'POST', { queries: [{ id: 'a', q: '' }, { id: 'a', q: '' }] }), 'one', reader)).status).toBe(400);
    expect((await handleHostTelemetry(request(QUERY, 'POST', { q: 'x'.repeat(97 * 1024) }), 'one', reader)).status).toBe(413);
    expect(reader.queryBatch).toHaveBeenCalledOnce();
  });

  it('uses on-read symbolication permissions for event results without changing other batch items', async () => {
    const stack = 'Error: broken\n    at render (https://code.example/component.js:1:2)';
    const event = TelemetrySanitizer.normalizeEvent({ name: 'tile.error', level: 'error', attrs: { stack } }, { projectId: 'one' })!;
    const symbolicated = {
      stackHash: '12', resolvedStack: 'render (tiles/hero.tsx:9:4)', topFile: 'tiles/hero.tsx',
      topLine: 9, topCol: 4, topFunction: 'render', status: 'ok', symbolicatedAt: event.ts,
      sourceContext: [{ line: 9, text: 'throw err', highlight: true }],
    } as const;
    const meta = { source: 'raw', from: event.ts, to: event.ts, warnings: [] } as const;
    const reader = mockReader(vi.fn().mockResolvedValue({
      results: [
        { id: 'events', dataset: { kind: 'events', rows: [{ ...event, symbolicated }], columns: [], totalEvents: 1, query: '', hasMore: false, meta } },
        { id: 'count', dataset: { kind: 'kpi', rows: [{ count: 1 }], columns: [], totalEvents: 1, query: '| count', meta } },
      ],
    }));
    const body = { queries: [{ id: 'events', q: '' }, { id: 'count', q: '| count' }] };
    const restricted = await handleHostTelemetry(request(QUERY, 'POST', body), 'one', reader);
    const visible = await handleHostTelemetry(request(QUERY, 'POST', body), 'one', reader, { canReadCode: true });
    const { sourceContext, ...publicStack } = symbolicated;
    const redactedBody = await restricted.json();
    expect(redactedBody.results[0].dataset.rows[0].symbolicated).toEqual(publicStack);
    expect(redactedBody.results[1].dataset.rows).toEqual([{ count: 1 }]);
    expect((await visible.json()).results[0].dataset.rows[0].symbolicated.sourceContext).toEqual(sourceContext);
  });

  it('rejects unauthenticated and cross-origin browser requests before reaching the reader', async () => {
    const reader = mockReader();
    const config = { projectId: 'one', telemetry: { reader }, people: new Map() } as unknown as IHostConfig;
    const run = (req: Request) => tryHostEditorDoor(QUERY, req, { config, extension: null, keepAlive: (work) => work });
    expect((await run(request(QUERY, 'POST', { q: '' })))?.status).toBe(401);
    expect((await run(request(QUERY, 'POST', { q: '' }, { origin: 'https://another.example' })))?.status).toBe(403);
    expect(reader.queryBatch).not.toHaveBeenCalled();
  });
});

describe('project telemetry management HTTP', () => {
  it('accepts a program grant for telemetry management and rejects a content-scope grant', async () => {
    const { stores, close } = setup();
    try {
      const path = `${TELEMETRY_PATH}/dashboards`;
      const run = (permission: string, scopeId: string, query: string) => {
        const may = [{ projectId: 'one', permission, scopeId }];
        const config = {
          projectId: 'one',
          telemetry: { reader: mockReader() },
          telemetryManagement: stores,
          people: new Map([['program-owner', may]]),
          identity: {
            caller: () => Promise.resolve({
              person: { id: 'program-owner', via: 'test', login: 'owner' },
              proof: { kind: 'program', via: [] },
              current: { may },
            }),
          },
        } as unknown as IHostConfig;
        const dashboard = { slug: 'program', title: 'Program dashboard', widgets: [{ id: 'events', title: 'Events', viz: 'kpi', query }] };
        return tryHostEditorDoor(path, request(path, 'POST', dashboard, { authorization: 'Bearer test-program' }), {
          config, extension: null, keepAlive: (work) => work,
        });
      };
      expect((await run('content.edit', 'common', '| count'))?.status).toBe(403);
      expect((await run(TELEMETRY_MANAGE_PERMISSION, '*', 'route='))?.status).toBe(400);
      expect((await run(TELEMETRY_MANAGE_PERMISSION, '*', '| count'))?.status).toBe(200);
      expect(await stores.dashboards.list('one')).toMatchObject([{ slug: 'program' }]);
    } finally {
      close();
    }
  });

  it('validates every dashboard query before saving and isolates projects', async () => {
    const { stores, close } = setup();
    try {
      const reader = mockReader();
      const path = `${TELEMETRY_PATH}/dashboards`;
      const options = { management: stores, canManage: true };
      const widget = { id: 'one', title: 'Errors', viz: 'kpi', query: '| stats errors' };
      const dashboard = { slug: 'site-health', title: 'Site health', widgets: [widget] };
      const run = (req: Request, projectId = 'one', canManage = true) => handleHostTelemetry(req, projectId, reader, { ...options, canManage });
      expect((await run(request(path, 'POST', dashboard), 'one', false)).status).toBe(403);
      expect((await run(request(path, 'POST', { ...dashboard, widgets: [widget, { ...widget, id: 'broken', query: 'route=' }] }))).status).toBe(400);
      expect(await (await run(request(path))).json()).toEqual({ dashboards: [] });
      const created = await run(request(path, 'POST', dashboard, { 'if-none-match': '*' }));
      expect(created.status).toBe(201);
      const saved = await created.json() as { id: string; updatedAtMs: number };
      expect((await run(request(path, 'POST', dashboard, { 'if-none-match': '*' }))).status).toBe(409);
      expect(await (await run(request(path), 'two')).json()).toEqual({ dashboards: [] });
      expect((await run(request(`${path}/${saved.id}`, 'PATCH', { title: 'Another site' }), 'two')).status).toBe(404);
      expect((await run(request(`${path}/${saved.id}`, 'PATCH', { title: 'Updated' }))).status).toBe(200);
      expect((await run(request(`${path}/${saved.id}`, 'PATCH', { title: 'Stale update', updatedAtMs: saved.updatedAtMs }))).status).toBe(409);
      expect(await (await run(request(path))).json()).toMatchObject({ dashboards: [{ id: saved.id, title: 'Updated' }] });
    } finally {
      close();
    }
  });

  it('evaluates default rules in one batch and invalidates on mute, edit and delete', async () => {
    const { stores, close } = setup();
    try {
      const reader = mockReader(vi.fn().mockImplementation(({ queries }) => Promise.resolve({
        results: queries.map(({ id }: { id: string }) => ({
          id,
          dataset: { kind: 'table', rows: [{ count: 5, route: '/home', node: 'hero' }] },
        })),
      })));
      const path = `${TELEMETRY_PATH}/alerts`;
      const run = (req: Request) => handleHostTelemetry(req, 'one', reader, { management: stores, canManage: true });
      const alerts = await (await run(request(path))).json();
      expect(alerts).toMatchObject({ alerts: [{ id: 'tile-errors', enabled: true }, { id: 'slow-actions', enabled: true }] });
      expect(await (await run(request(`${path}/active`))).json()).toMatchObject({
        alerts: [{ rule: { id: 'tile-errors' }, nodeId: 'hero', route: '/home', value: 5 }],
      });
      await run(request(`${path}/active`));
      expect(reader.queryBatch).toHaveBeenCalledOnce();
      expect(reader.queryBatch.mock.calls[0][0].queries).toHaveLength(2);
      for (const { q } of reader.queryBatch.mock.calls[0][0].queries) expect(TelemetryQueryParser.parse(q)).toMatchObject({ ok: true });
      expect((await run(request(`${path}/tile-errors`, 'PATCH', { mutedUntilMs: Date.now() + 600_000 }))).status).toBe(200);
      expect(await (await run(request(`${path}/active`))).json()).toEqual({ alerts: [] });
      expect(reader.queryBatch).toHaveBeenCalledTimes(2);
      expect(reader.queryBatch.mock.calls[1][0].queries).toHaveLength(1);
      expect((await run(request(`${path}/slow-actions`, 'PATCH', { metric: 'missing' }))).status).toBe(400);
      expect((await run(request(`${path}/slow-actions`, 'DELETE'))).status).toBe(204);
      expect(await (await run(request(`${path}/active`))).json()).toEqual({ alerts: [] });
      expect(reader.queryBatch).toHaveBeenCalledTimes(2);
    } finally {
      close();
    }
  });

  it('finds the affected page, tile version and node from actual MQL output', async () => {
    const { stores, close } = setup();
    try {
      const reader = new MemoryTelemetryStore();
      const tile = { brand: '@example/site', name: 'hero', version: '1.0.0', nodeId: 'hero-node' };
      const emit = (projectId: string, name: string, index: number) => TelemetrySanitizer.normalizeEvent({
        name, ts: Date.now() - 1500 + index,
        ...(name === 'action.ok' ? { stage: 'action', durationMs: 2500 } : { level: 'error', statusCode: 500 }),
      }, { projectId, tile, pageId: 'home', route: '/home' })!;
      await reader.writeBatch(Array.from({ length: 5 }, (_, i) => emit('one', 'client.error', i)));
      await reader.writeBatch([emit('one', 'action.ok', 7), emit('two', 'client.error', 8)]);
      const evaluate = new TelemetryAlertEvaluation();
      const alerts = await evaluate.active({ projectId: 'one', store: stores.alerts, reader });
      expect(alerts).toMatchObject([
        { rule: { id: 'tile-errors' }, route: '/home', pageId: 'home', nodeId: 'hero-node', tileBrand: '@example/site', tileVersion: '1.0.0', value: 5 },
        { rule: { id: 'slow-actions' }, tileName: 'hero', value: 2500 },
      ]);
      expect(await evaluate.active({ projectId: 'two', store: stores.alerts, reader })).toEqual([]);
    } finally {
      close();
    }
  });
});

describe('telemetry alert operator and cache', () => {
  it.each<[TTelemetryAlertOperator, number, number | null, boolean]>([
    ['>', 5, null, false],
    ['>=', 5, null, true],
    ['<', 4, null, true],
    ['<=', 5, null, true],
    ['delta_pct_lt', 7, -15, true],
    ['delta_pct_gt', 2, null, false],
    ['delta_pct_gt', 2, 20, true],
  ])('evaluates %s', (operator, value, delta, expected) => {
    expect(telemetryAlertMatches({ operator, threshold: 5 }, value, delta)).toBe(expected);
  });

  it('expires the cache per project and uses muted expiry as a bound', async () => {
    const { stores, close } = setup();
    try {
      let now = Date.parse('2026-12-12T17:00:00Z');
      const evaluate = new TelemetryAlertEvaluation(() => now);
      const reader = mockReader(vi.fn().mockResolvedValue({ results: [] }));
      const base = { reader, store: stores.alerts };
      const saved = {
        id: 'tile-errors', name: 'Errors', enabled: true, severity: 'warn', query: '| stats errors', metric: 'errors',
        operator: '>=', threshold: 5, window: '1h', targetKind: 'site', targetRef: '', mutedUntilMs: now + 1_000,
      } as const;
      await stores.alerts.put('one', saved, 0);
      await evaluate.active({ ...base, projectId: 'one' });
      await evaluate.active({ ...base, projectId: 'two' });
      expect(reader.queryBatch).toHaveBeenCalledTimes(2);
      expect(reader.queryBatch.mock.calls[0][0].queries).toHaveLength(1);
      expect(reader.queryBatch.mock.calls[1][0].queries).toHaveLength(2);
      now += 1_000;
      await evaluate.active({ ...base, projectId: 'one' });
      await evaluate.active({ ...base, projectId: 'two' });
      expect(reader.queryBatch).toHaveBeenCalledTimes(3);
      expect(reader.queryBatch.mock.calls[2][0].queries).toHaveLength(2);
      now += 60_000;
      await evaluate.active({ ...base, projectId: 'two' });
      expect(reader.queryBatch).toHaveBeenCalledTimes(4);
    } finally {
      close();
    }
  });
});
