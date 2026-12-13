import { describe, expect, it, vi } from 'vitest';
import type { IMembership } from '@mosetta/tenancy';
import { McpPaletteToolset, McpProtocolServer } from '../src/mcp';

const check = { name: 'check_code', description: 'Check the project sources', readOnly: true };
const input = { type: 'object', properties: { note: { type: 'string' } } };
const moduleId = '@mosetta/forge@0.0.1/sandbox/server';

function fixture(sites: string[] = []) {
  let connected = true;
  const fetch = vi.fn(async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/api/server-action/') {
      const actions = [
        { name: 'check', input, tool: check.name, mcp: check },
        { name: 'events', input, stream: true, tool: 'events', mcp: { ...check, name: 'events' } },
        { name: 'hidden', input, tool: 'legacy' },
      ];
      return Response.json({ modules: connected && url.hostname === 'one.projects.test' ? [{ module: moduleId, actions }] : [] });
    }
    if (!connected) return new Response(null, { status: 403 });
    if (url.pathname.endsWith('/events')) return new Response('data: 7\n\nevent: end\ndata: {}\n\n');
    return Response.json({ input: await request.json() });
  });
  const sitesOf = vi.fn(() => Promise.resolve(sites.map((subdomain) => ({
    project: { mode: 'shared', status: 'active', subdomain },
  } as IMembership))));
  const server = new McpProtocolServer({
    name: 'mosetta', version: '1',
    authenticate: () => Promise.resolve({ id: 'alice', login: 'alice', via: 'oidc' }),
    tools: () => ({
      palettes: new McpPaletteToolset({ fetch, projectsDomain: 'projects.test', sitesOf }, { id: 'alice' }),
      tools: [],
    }),
  });
  const post = (body: unknown, search = '') => server.serve(new Request('https://api.test/mcp' + search, {
    method: 'POST', body: JSON.stringify(body),
  }));
  const revoke = () => {
    connected = false;
  };
  return { post, fetch, revoke, sitesOf };
}

const list = (site?: string) => ({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { site } });
const call = (name: string, args: unknown) => ({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });

describe('MCP palette discovery', () => {
  it('shares discovery only within one request, forwards arguments, and denies a revoked tool', async () => {
    const f = fixture();
    const res = await f.post([list(), list(), call('check_code', { note: 'test' })], '?site=one');
    expect(res.status).toBe(200);
    const [first] = await res.json() as { result: { tools: unknown[] } }[];
    expect(first.result.tools).toHaveLength(2);
    expect(first.result.tools[0]).toMatchObject({ name: check.name, description: check.description, inputSchema: input, annotations: { readOnlyHint: true } });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.fetch.mock.calls[1][0].url).toBe('https://one.projects.test/api/server-action/' + moduleId + '/check');
    expect(await f.post(call(check.name, { site: 'two' }))).toHaveProperty('status', 403);
    f.revoke();
    expect(await (await f.post(list('one'))).json()).toMatchObject({ result: { tools: [] } });
    expect((await f.post(call(check.name, { site: 'one' }))).status).toBe(403);
  });

  it('automatically selects the only project in the credential ceiling, without combining projects', async () => {
    const f = fixture(['one']);
    const res = await f.post([list(), call('check_code', {})]);
    expect(res.status).toBe(200);
    expect(f.sitesOf).toHaveBeenCalledTimes(1);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    const multi = fixture(['one', 'two']);
    expect(await (await multi.post(list())).json()).toMatchObject({ result: { tools: [] } });
    expect(multi.fetch).not.toHaveBeenCalled();
  });

  it('keeps global discovery unscoped and rejects conflicting selectors before any site fetch', async () => {
    const f = fixture();
    expect(await (await f.post(list())).json()).toMatchObject({ result: { tools: [] } });
    expect((await f.post(list('two'), '?site=one')).status).toBe(403);
    expect((await f.post(list('x.test'))).status).toBe(403);
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('reads a completed stream and does not send the API site selector as action input', async () => {
    const f = fixture();
    const result = await (await f.post(call('events', { site: 'one' }))).json();
    expect(result).toMatchObject({ result: { content: [{ text: JSON.stringify([7], null, 2) }] } });
    const checked = await (await f.post(call('check_code', { site: 'one', note: 'test' }))).json();
    expect(checked).toMatchObject({ result: { content: [{ text: JSON.stringify({ input: { note: 'test' } }, null, 2) }] } });
  });
});
