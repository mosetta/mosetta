import assert from 'node:assert/strict';
import test from 'node:test';
import { cabinetProjectsActionUrl, checkCreatedSite, createMcpClient, LatencyProfiler, waitForRetiredSite } from './apiSmoke.mjs';

test('Cabinet action URLs keep canonical separators and support legacy module IDs at the configured origin', () => {
  const origin = 'https://platform.example';
  const canonical = '@mosetta/platform@0.0.46/projects/server';
  const legacy = '_cabinet-projects-server-0_0_46';
  assert.equal(cabinetProjectsActionUrl(origin, canonical, 'myAccount'), `${origin}/api/server-action/${canonical}/myAccount`);
  assert.equal(cabinetProjectsActionUrl(origin, legacy, 'removeSite'), `${origin}/api/server-action/${legacy}/removeSite`);
  assert.throws(() => cabinetProjectsActionUrl(origin, encodeURIComponent(canonical), 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, canonical + '\n', 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, '//other.example/projects/server', 'myAccount'), /Invalid Cabinet projects server-action module/);
  assert.throws(() => cabinetProjectsActionUrl(origin, canonical, '../other'), /Invalid Cabinet projects action/);
  assert.throws(() => cabinetProjectsActionUrl('https://platform.example@other.example', canonical, 'myAccount'), /fixed HTTP\(S\) origin/);
});

test('creation returns the same active site that the owner can see in Cabinet', () => {
  const check = (projects) => checkCreatedSite({ ok: true, account: { projects } }, 'site-id', 'my-site');
  const site = { id: 'site-id', subdomain: 'my-site', status: 'active' };
  check([site]);
  for (const projects of [[], [{ ...site, id: 'other' }], [{ ...site, status: 'provisioning' }], [{ ...site, subdomain: 'other' }]]) {
    assert.throws(() => check(projects), /missing or inactive/);
  }
});

test('Cabinet error envelopes count as failed calls and retain safe correlation fields', async (t) => {
  const requestId = 'c0cc5c7f-61df-4c3a-a500-04407006a450';
  const profiler = new LatencyProfiler();
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(
    { ok: false, code: 'IDENTITY_UNAVAILABLE', message: 'detail for internal use' },
    { headers: { 'cf-ray': 'fixture-ray' } },
  )));
  await assert.rejects(profiler.cabinetAction('cabinet.createSite', 'https://platform.example/createSite', { expectedStatus: 200, requestId }), /IDENTITY_UNAVAILABLE/);
  const report = profiler.summary('fixture', false);
  assert.equal(report.failedCount, 1);
  const [record] = report.records;
  assert.equal(record.ok, false);
  assert.equal(record.status, 200);
  assert.equal(record.cfRay, 'fixture-ray');
  assert.equal(record.requestId, requestId);
  assert.equal(record.applicationCode, 'IDENTITY_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(report), /detail for internal use/);
});

test('Cabinet success keeps the response payload and a successful timing record', async (t) => {
  const profiler = new LatencyProfiler();
  const account = { ok: true, account: { owned: 0, limit: 1 } };
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(account)));
  assert.deepEqual(await profiler.cabinetAction('cabinet.myAccount', 'https://platform.example/myAccount', { expectedStatus: 200 }), account);
  assert.equal(profiler.summary('fixture', true).failedCount, 0);
});

function mcpFixture(t, reply) {
  const profiler = new LatencyProfiler();
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => reply(JSON.parse(body)));
  return { profiler, client: createMcpClient(profiler, 'https://api.example', 'fixture-secret') };
}

for (const transport of ['json', 'sse']) {
  for (const kind of ['tool', 'rpc']) {
    test(`MCP ${kind} error over ${transport} marks the HTTP 200 record failed without leaking payloads`, async (t) => {
      const { profiler, client } = mcpFixture(t, ({ id }) => {
        const failure = kind === 'tool'
          ? { result: { isError: true, content: [{ type: 'text', text: 'private detail: fixture-secret' }] } }
          : { error: { code: -32602, message: 'private detail', data: { token: 'fixture-secret' } } };
        const envelope = { jsonrpc: '2.0', id, ...failure };
        const headers = { 'cf-ray': 'fixture-ray' };
        if (transport === 'json') return Response.json(envelope, { headers });
        const data = JSON.stringify(envelope, null, 2).split('\n').map((line) => `data: ${line}`).join('\r\n');
        return new Response(`data: {"method":"notifications/progress"}\r\n\r\n${data}\r\n\r\n`, {
          headers: { ...headers, 'content-type': 'text/event-stream' },
        });
      });
      const code = kind === 'tool' ? 'MCP_TOOL_ERROR' : 'MCP_JSON_RPC_ERROR';
      const call = kind === 'tool' ? client.callTool('mcp.probe', 'read_page') : client.rpc('mcp.probe', 'initialize');
      await assert.rejects(call, (error) => {
        const report = profiler.summary('fixture', false, error.message);
        assert.equal(report.totalCalls, 1);
        assert.equal(report.failedCount, 1);
        const [record] = report.records;
        assert.equal(record.ok, false);
        assert.equal(record.status, 200);
        assert.equal(record.applicationCode, code);
        assert.equal(record.cfRay, 'fixture-ray');
        assert.ok(error.message.includes(code));
        if (kind === 'rpc') assert.match(error.message, /-32602/);
        assert.doesNotMatch(JSON.stringify(report), /private detail|fixture-secret/);
        return true;
      });
    });
  }
}

test('MCP treats malformed data and unexpected HTTP failures as private', async (t) => {
  const { profiler, client } = mcpFixture(t, ({ id }) => {
    if (id === 1) return Response.json({ error: { code: 'fixture-secret', message: 'fixture-secret' } });
    if (id === 2) return new Response('data: fixture-secret\n\n');
    if (id === 3) return new Response('fixture-secret', { status: 503 });
    throw new Error('fixture-secret');
  });
  for (const code of ['MCP_JSON_RPC_ERROR', 'MCP_INVALID_RESPONSE', 'HTTP 503', 'Request failed']) {
    await assert.rejects(client.rpc('mcp.probe', 'initialize'), (error) => {
      assert.ok(error.message.includes(code));
      assert.doesNotMatch(JSON.stringify(profiler.summary('fixture', false, error.message)), /fixture-secret/);
      return true;
    });
  }
  assert.equal(profiler.summary('fixture', false).failedCount, 4);
});

test('MCP matches the response to the active request on both transports', async (t) => {
  const { profiler, client } = mcpFixture(t, ({ id }) => {
    const stale = { jsonrpc: '2.0', id: id + 1, result: { ok: false } };
    if (id === 1) return Response.json(stale);
    const current = { jsonrpc: '2.0', id, result: { ok: true } };
    return new Response([stale, current, stale].map((reply) => 'data: ' + JSON.stringify(reply)).join('\n\n'));
  });
  await assert.rejects(client.rpc('mcp.wrong', 'initialize'), /MCP_INVALID_RESPONSE/);
  assert.deepEqual(await client.rpc('mcp.right', 'initialize'), { ok: true });
  assert.equal(profiler.summary('fixture', false).failedCount, 1);
});

test('MCP keeps successful RPC, JSON and plain text tool results unchanged', async (t) => {
  const plain = { content: [{ type: 'text', text: 'ready' }] };
  const replies = [{ tools: [] }, { content: [{ type: 'text', text: '{"ok":true}' }] }, plain];
  const { profiler, client } = mcpFixture(t, ({ id }) => Response.json({ jsonrpc: '2.0', id, result: replies[id - 1] }));
  assert.deepEqual(await client.rpc('mcp.list', 'tools/list'), { tools: [] });
  assert.deepEqual(await client.callTool('mcp.read', 'read_page'), { ok: true });
  assert.deepEqual(await client.callTool('mcp.plain', 'list_pages'), { raw: 'ready', result: plain });
  assert.equal(profiler.summary('fixture', true).failedCount, 0);
});

const retiredSite = 'https://canary.example';

function probeClock() {
  let elapsed = 0;
  return { timeoutMs: 3_000, now: () => elapsed, wait: async (ms) => { elapsed += ms; } };
}

test('retirement verification waits for a cached HTTP 200 to become 404', async (t) => {
  const profiler = new LatencyProfiler();
  const statuses = [200, 404];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, `${retiredSite}/`);
    assert.equal(options.method, 'GET');
    return new Response(null, { status: statuses.shift() });
  });
  await waitForRetiredSite(profiler, retiredSite, probeClock());
  assert.deepEqual(profiler.records.map(({ status, ok }) => ({ status, ok })), [{ status: 200, ok: true }, { status: 404, ok: true }]);
});

for (const status of [302, 503]) {
  test(`retirement verification fails immediately on unexpected HTTP ${status}`, async (t) => {
    const profiler = new LatencyProfiler();
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status, headers: { 'cf-ray': 'fixture-error' } }));
    await assert.rejects(waitForRetiredSite(profiler, retiredSite, probeClock()), new RegExp(`HTTP ${status}.*fixture-error`));
    assert.equal(profiler.records.length, 1);
    assert.equal(profiler.records[0].ok, false);
  });
}

test('retirement verification fails if the site remains HTTP 200 at its deadline', async (t) => {
  const profiler = new LatencyProfiler();
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers: { 'cf-ray': 'fixture-stale' } }));
  await assert.rejects(waitForRetiredSite(profiler, retiredSite, probeClock()), /still returned HTTP 200 after 3000ms.*fixture-stale/);
  assert.deepEqual(profiler.records.map(({ status }) => status), [200, 200, 200]);
});
