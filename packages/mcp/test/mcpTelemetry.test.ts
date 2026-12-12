import { describe, expect, it, vi } from 'vitest';
import { TELEMETRY_PATH } from '@mosetta/host-platform/host';
import { IdentityError } from '@mosetta/identity';
import { TELEMETRY_HEALTH_WINDOWS, TELEMETRY_MQL_GUIDE, TELEMETRY_QUERY_RETENTION, telemetryHealthQueries, TelemetryQueryParser } from '@mosetta/telemetry/query';
import type { ITelemetryMqlBatchItem } from '@mosetta/telemetry/query';
import { McpContentToolset, McpProtocolServer } from '../src/mcp';

const PERSON = { id: 'editor', via: 'oidc', login: 'editor' };
const FROM = '2026-12-11T00:00:00.000Z';
const TO = '2026-12-12T00:00:00.000Z';
const META = { source: 'raw', from: FROM, to: TO, warnings: [] };
const ANNOTATED_ERROR = { ts: TO, route: '/checkout', nodeId: 'purchase', symbolicated: { frames: [{ file: 'checkout.tsx' }] } };

const error = (code: string, message: string, status: number): Response => Response.json({ error: { code, message } }, { status });

function fixture() {
  const fetch = vi.fn(async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.hostname === 'foreign.projects.test') throw new IdentityError('FORBIDDEN');
    if (url.hostname === 'disabled.projects.test') return error('TELEMETRY_UNAVAILABLE', 'Telemetry is unavailable', 503);
    if (url.pathname === `${TELEMETRY_PATH}/schema`) {
      return Response.json({ fields: ['trace', 'event', 'attrs.<key>'], retention: TELEMETRY_QUERY_RETENTION, mql: TELEMETRY_MQL_GUIDE });
    }
    if (url.pathname === `${TELEMETRY_PATH}/alerts/active`) return Response.json({ alerts: [{ route: '/checkout', value: 5 }] });
    if (url.pathname === `${TELEMETRY_PATH}/dashboards`) {
      if (request.method === 'GET') return Response.json({ dashboards: [{ slug: 'checkout' }] });
      const body = await request.json() as { widgets: { query: string }[] };
      if (body.widgets.some((widget) => !TelemetryQueryParser.parse(widget.query).ok)) {
        return error('INVALID_QUERY', 'The widget contains invalid MQL', 400);
      }
      return Response.json({ id: 'dashboard-1', ...body });
    }
    if (url.pathname.endsWith('/query') && request.method === 'POST') {
      const body = await request.clone().json() as { q?: string; queries?: ITelemetryMqlBatchItem[] };
      if (body.queries) {
        return Response.json({ results: body.queries.map(({ id, q }) => ({
          id,
          dataset: id === 'bad'
            ? { kind: 'events', rows: [ANNOTATED_ERROR], meta: META, query: q }
            : { kind: 'table', rows: id === 'errors' ? [{ error: 'bad', errors: 5 }] : [], meta: META, query: q },
        })) });
      }
      return Response.json({ kind: 'events', rows: [ANNOTATED_ERROR, { ...ANNOTATED_ERROR, ts: FROM }], meta: META, query: body.q });
    }
    return error('NOT_FOUND', 'No route', 404);
  });
  const tools = () => McpContentToolset.forReach({
    projectsDomain: 'projects.test', sitesOf: () => Promise.resolve([]), contentModule: () => Promise.resolve(null), fetch,
  }, PERSON, {}).tools();
  const server = new McpProtocolServer({
    name: 'test', version: '1',
    authenticate: (request) => request.headers.get('authorization') === 'Bearer allowed'
      ? Promise.resolve(PERSON) : Promise.reject(new IdentityError('INVALID_PASS')),
    tools,
  });
  const post = (method: string, params: unknown = {}, token = 'allowed') => server.serve(new Request('https://api.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  const call = (name: string, args: Record<string, unknown>, token?: string) => post('tools/call', { name, arguments: args }, token);
  const rpcResult = async (response: Response) => {
    const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } };
    return result;
  };
  const answer = async (response: Response) => JSON.parse((await rpcResult(response)).content[0].text) as unknown;
  return { answer, call, fetch, post, rpcResult };
}

describe('MCP project telemetry', () => {
  it('uses valid MQL in every shared Workbench Health preset', () => {
    for (const window of TELEMETRY_HEALTH_WINDOWS) {
      for (const group of ['route', 'tile'] as const) {
        for (const { q } of telemetryHealthQueries({ window, group })) {
          expect(TelemetryQueryParser.parse(q), q).toMatchObject({ ok: true });
        }
      }
    }
  });

  it('registers the telemetry readers and dashboard tools on the existing authenticated server', async () => {
    const f = fixture();
    const { result } = await (await f.post('tools/list')).json() as { result: { tools: { name: string; annotations: object }[] } };
    const readers = ['telemetry_schema', 'telemetry_query', 'site_health', 'lookup_trace', 'list_dashboards'];
    for (const name of readers) expect(result.tools.find((tool) => tool.name === name)?.annotations).toMatchObject({ readOnlyHint: true });
    expect(result.tools.find((tool) => tool.name === 'save_dashboard')?.annotations).toMatchObject({ readOnlyHint: false });
    const schema = await f.answer(await f.call('telemetry_schema', { site: 'shop' }));
    expect(schema).toMatchObject({ retention: { rawDays: 14, rollupDays: 180, rollupFields: ['route', 'name', 'stage'] }, mql: TELEMETRY_MQL_GUIDE });
  });

  it('forwards a batch once and prevents payload fields from selecting a foreign project', async () => {
    const f = fixture();
    const queries = [{ id: 'count', q: '| count', from: FROM, to: TO }, { id: 'raw', q: '' }];
    const result = await f.answer(await f.call('telemetry_query', { site: 'shop', queries: queries.map((query) => ({ ...query, projectId: 'victim' })) }));
    expect(result).toMatchObject({ results: [{ id: 'count' }, { id: 'raw' }] });
    expect(f.fetch).toHaveBeenCalledTimes(1);
    const request = f.fetch.mock.calls[0][0];
    expect(request.url).toBe(`https://shop.projects.test${TELEMETRY_PATH}/query`);
    expect(request.method).toBe('POST');
    expect(await request.json()).toEqual({ queries });
  });

  it('returns grouped health, active alerts, symbolicated samples and chronological trace events', async () => {
    const f = fixture();
    const result = await f.answer(await f.call('site_health', { site: 'shop', window: '24h' }));
    expect(result).toMatchObject({
      pages: { query: expect.stringContaining('by route') }, tiles: { query: expect.stringContaining('by tileBrand') },
      topErrors: { rows: [{ error: 'bad', errors: 5 }] }, errorSamples: { bad: ANNOTATED_ERROR },
      alerts: [{ route: '/checkout', value: 5 }],
    });
    const trace = await f.answer(await f.call('lookup_trace', { site: 'shop', traceId: 'trace-1234' }));
    expect(trace).toMatchObject({
      query: 'last=14d traceId="trace-1234" | limit 200', rows: [{ ...ANNOTATED_ERROR, ts: FROM }, ANNOTATED_ERROR],
    });
  });

  it('refuses anonymous callers, foreign projects and unavailable telemetry', async () => {
    const f = fixture();
    expect((await f.call('telemetry_schema', { site: 'shop' }, 'denied')).status).toBe(401);
    expect(f.fetch).not.toHaveBeenCalled();
    expect((await f.call('telemetry_query', { site: 'foreign', q: '| count' })).status).toBe(403);
    const disabled = await f.rpcResult(await f.call('telemetry_schema', { site: 'disabled' }));
    expect(disabled).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('TELEMETRY_UNAVAILABLE') }] });
  });

  it('reports the dashboard API validation error and saves a valid definition on the chosen project', async () => {
    const f = fixture();
    const dashboard = { site: 'shop', slug: 'checkout', title: 'Checkout' };
    const widget = { id: 'errors', title: 'Errors', viz: 'kpi' };
    const invalid = await f.rpcResult(await f.call('save_dashboard', { ...dashboard, widgets: [{ ...widget, query: '| nonsense' }] }));
    expect(invalid).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('INVALID_QUERY') }] });
    const saved = await f.answer(await f.call('save_dashboard', { ...dashboard, widgets: [{ ...widget, query: '| errors' }] }));
    expect(saved).toMatchObject({ id: 'dashboard-1', slug: 'checkout', widgets: [{ ...widget, query: '| errors' }] });
    expect(await f.answer(await f.call('list_dashboards', { site: 'shop' }))).toEqual({ dashboards: [{ slug: 'checkout' }] });
  });
});
