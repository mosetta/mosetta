import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { loadCanaryEnv, SYNTHETIC_PNG } from '../lib/env.mjs';
import { createMcpClient } from '../lib/mcp.mjs';
import { singleVpsFetch } from '../lib/singleVpsFetch.mjs';

const env = loadCanaryEnv({ E2E_TARGET: 'local' });

test('loopback transport preserves signed paths, bytes, Host, manual redirects, cookies and MCP sessions', async (t) => {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    calls.push({ headers: req.headers, url: req.url, body: await buffer(req) });
    if (req.url === '/mcp') {
      res.writeHead(200, { 'mcp-session-id': 'session' }).end('{"result":{}}');
    } else if (req.method === 'PUT') {
      res.writeHead(204).end();
    } else {
      res.writeHead(302, { location: env.platformOrigin, 'set-cookie': ['one=1; Secure', 'two=2; Secure'] }).end();
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const native = globalThis.fetch;
  const local = singleVpsFetch(env.frontOrigin, String(server.address().port));
  const result = await local(env.authOrigin + '/start');
  assert.equal(result.status, 302);
  assert.deepEqual(result.headers.getSetCookie(), ['one=1; Secure', 'two=2; Secure']);
  assert.equal(result.headers.get('location'), env.platformOrigin);
  await result.arrayBuffer();
  const upload = await local('https://s3.mosetta.localhost/abc%20def?sig=a%2Bb%3D', { method: 'PUT', body: SYNTHETIC_PNG });
  assert.equal(upload.status, 204);
  const mcp = createMcpClient(env.apiOrigin, 'test', local);
  await mcp.rpc('initialize');
  await mcp.rpc('tools/list');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].headers.host, 'auth.mosetta.localhost');
  assert.equal(calls[0].headers['x-forwarded-proto'], 'https');
  assert.equal(calls[1].headers.host, 's3.mosetta.localhost');
  assert.equal(calls[1].url, '/abc%20def?sig=a%2Bb%3D');
  assert.deepEqual(calls[1].body, SYNTHETIC_PNG);
  assert.equal(calls[2].headers.host, 'api.mosetta.localhost');
  assert.equal(calls[2].headers.authorization, 'Bearer test');
  assert.equal(calls[3].headers['mcp-session-id'], 'session');
  assert.equal(globalThis.fetch, native);
});

test('loopback transport rejects bad ports and never sends requests to unrelated origins', async () => {
  for (const port of ['', '8080.1', '65536', '0', undefined]) {
    assert.throws(() => singleVpsFetch(env.frontOrigin, port), /E2E_VPS_HTTP_PORT/);
  }
  const local = singleVpsFetch(env.frontOrigin, '8080');
  for (const url of ['http://mosetta.localhost', 'https://other.invalid', 'https://mosetta.localhost:9443', 'https://notmosetta.localhost']) {
    await assert.rejects(local(url), /Unexpected origin/);
  }
});
