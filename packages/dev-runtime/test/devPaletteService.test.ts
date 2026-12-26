import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { entityArtifactPath } from '@mosetta/core/naming';
import { COLLECTOR } from '@mosetta/host-platform/dev-palettes';
import { createMemoryDevRuntime } from '../src/dev-runtime';

const code = `export default {
  async fetch(request, env) {
    await env.TELEMETRY.emit([null, {}, { name: 'probe.sent', stage: 'action', traceId: 'untrusted', projectId: 'untrusted' }]);
    await env.DATABASE.migrate([{ name: '001', sql: 'CREATE TABLE entries (id INTEGER PRIMARY KEY)' }]);
    await env.DATABASE.query('INSERT INTO entries DEFAULT VALUES', []);
    const count = (await env.DATABASE.query('SELECT COUNT(*) FROM entries', [])).rows[0][0];
    const callback = await env.CALLER_OUTBOUND.fetch(new URL('/__mosetta__/bindings/collector/schema', request.url).href, {
      headers: { authorization: 'untrusted', 'x-mosetta-project-id': 'untrusted' },
    });
    return Response.json({ count, reply: await callback.json(), secret: !!env.SECRETS });
  }
};`;

const check = `export default {
  async fetch(request, env) {
    const rows = await env.DATABASE.query("SELECT name FROM sqlite_schema WHERE name='entries'", []);
    return Response.json({ tables: rows.rows });
  }
};`;

const { palette, tools } = COLLECTOR;
const version = '0.1.0';
const moduleId = `${palette}@${version}/probe/server`;
const query = '?' + new URLSearchParams({ palette, version }).toString();
const policy = '/__mosetta__/distributions/capabilities' + query;
const extensions = '/__mosetta__/distributions/extensions' + query;
const actionPath = '/api/server-action/' + moduleId + '/read';
const point = 'mosetta.entity-badges';
const mcp = '/api/server-action/?mcp=1';

function fixtureFiles(): Record<string, string> {
  const versions = { latest: version, versions: [version] };
  const index = JSON.stringify({ version: 1, palettes: { [palette]: versions, testsite: versions } });
  const files: Record<string, string> = { 'private/index.json': index, 'public/index.json': index };
  const actions = tools.map((name, i) => ({
    name: i === 0 ? 'read' : 'query' + i,
    input: { type: 'object' }, capabilities: ['actions.invoke', 'database.write'], mcp: { name, description: name, readOnly: true },
    ...(i === 0 ? { provides: [point] } : {}),
  }));
  for (const [pkg, body] of [[palette, code], ['testsite', check]]) {
    const ref = `${pkg}@${version}/probe`;
    const id = ref + '/server';
    const integrity = 'sha256-' + createHash('sha256').update(body).digest('base64');
    const base = { version: 1, pkg, release: version };
    const offers = { handlers: [], actions: pkg === palette ? actions : [{ name: 'check', capabilities: ['database.read'] }] };
    files[`public/${pkg}@${version}/manifest.json`] = JSON.stringify({ ...base, entities: [{ id: ref + '/component' }] });
    files[`private/${pkg}@${version}/manifest.json`] = JSON.stringify({ ...base, entities: [{ id, integrity, dependencies: [], offers }] });
    files['private/' + entityArtifactPath(id)] = body;
  }
  return files;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('installed services in the local Workbench', () => {
  it('scopes DB and callback to a signed-in, approved release and applies independent data and MCP switches', async () => {
    const callbacks: Request[] = [];
    vi.stubEnv('TELEMETRY_INGEST_URL', 'https://collector.invalid/');
    vi.stubEnv('TELEMETRY_INGEST_SECRET', 'test-secret');
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith('/v1/palette/schema')) callbacks.push(request);
      return Promise.resolve(Response.json({ ok: true }));
    });
    const bootstrap = 'b'.repeat(96);
    const runtime = await createMemoryDevRuntime({
      files: fixtureFiles(),
      contentProfile: { bootstrap, expiresAtMs: Date.now() + 60_000, root: 'a'.repeat(64) },
    });
    try {
      const login = await runtime.fetch('/__mosetta__/dev/session?key=' + bootstrap);
      const cookie = login.headers.get('set-cookie')!.split(';')[0];
      const headers = { origin: runtime.origin, cookie, 'content-type': 'application/json' };
      const run = (path: string, method: string, body?: unknown) => runtime.fetch(path, { method, headers, body: JSON.stringify(body) });
      const names = async () => {
        const response = await run(mcp, 'GET');
        expect(response.status, await response.clone().text()).toBe(200);
        const { modules } = await response.json() as { modules: { actions: { tool?: string }[] }[] };
        return modules.flatMap((mod) => mod.actions.flatMap((item) => item.tool ?? []));
      };
      expect(await names()).toEqual([]);
      expect((await run(actionPath, 'POST', {})).status).toBe(403);
      const consent = await run(policy, 'PATCH', { revision: 0, granted: ['actions.invoke', 'database.write'] });
      expect(consent.status, await consent.clone().text()).toBe(200);
      expect(await names()).toEqual(tools);
      expect((await runtime.fetch(actionPath, { method: 'POST', body: '{}' })).status).toBe(403);
      expect(callbacks).toHaveLength(0);
      const action = await run(actionPath, 'POST', {});
      expect(action.status, await action.clone().text()).toBe(200);
      expect(await action.json()).toEqual({ count: 1, reply: { ok: true }, secret: false });
      expect(callbacks).toHaveLength(1);
      expect(callbacks[0].headers.get('authorization')).toBeNull();
      expect(callbacks[0].headers.get('x-mosetta-project-id')).toBe('dev');
      expect(callbacks[0].headers.get('x-mosetta-ingest-secret')).toBe('test-secret');
      const logs = await runtime.fetch('/__mosetta__/logs/recent?name=probe.sent');
      expect(await logs.json()).toMatchObject({ events: [{ projectId: 'dev', traceId: action.headers.get('x-mosetta-trace-id') }] });
      const isolated = await run(`/api/server-action/testsite@${version}/probe/server/check`, 'POST', {});
      expect(await isolated.json()).toEqual({ tables: [] });
      const badges = () => run('/api/server-action/extension-point', 'POST', { point, input: {} });
      expect(await (await badges()).json()).toMatchObject({ results: [{ ok: true, data: { count: 2 } }] });
      const disable = (name: string) => run(extensions, 'PATCH', { kind: 'point', name, enabled: false });
      expect((await disable(point)).status).toBe(200);
      expect(await (await badges()).json()).toMatchObject({ results: [] });
      expect(await names()).toEqual(tools);
      expect((await disable('mosetta.mcp-tools')).status).toBe(200);
      expect(await names()).toEqual([]);
      expect((await run(policy, 'PATCH', { revision: 1, granted: [] })).status).toBe(200);
      expect((await run(actionPath, 'POST', {})).status).toBe(403);
    } finally {
      await runtime.close();
    }
  });
});
