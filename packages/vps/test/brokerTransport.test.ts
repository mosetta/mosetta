import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { HttpBuildCoordinator } from '@mosetta/host-platform/platform';
import { brokerAuthorizer } from '../../../apps/builder/broker.mjs';
import { brokerTransport } from '../src/vpsApiGateway';

const origin = 'http://builder.test:8080';
const credential = crypto.randomUUID();

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP address');
  return 'http://127.0.0.1:' + address.port;
}

describe('private build broker', () => {
  it('distinguishes an unpublished broker from a malformed credential', () => {
    expect(brokerAuthorizer(undefined)(undefined)).toBe(true);
    expect(brokerTransport(origin, undefined, fetch)).toBe(fetch);
    for (const invalid of ['', 'short', 'x'.repeat(513), credential + ' ', credential + '\n']) {
      expect(() => brokerAuthorizer(invalid)).toThrow('Invalid builder credential');
    }
    const authorized = brokerAuthorizer(credential);
    expect(authorized('Bearer ' + credential)).toBe(true);
    for (const value of [undefined, credential, 'Basic ' + credential, 'Bearer ' + crypto.randomUUID()]) {
      expect(authorized(value)).toBe(false);
    }
  });

  it('rejects other origins and endpoints before dispatch and preserves the caller headers', async () => {
    const dispatch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const send = brokerTransport(origin, credential, dispatch);
    for (const [url, method] of [
      ['http://builder.test:8081/ping', 'GET'],
      ['https://builder.test:8080/build', 'POST'],
      ['http://other.test:8080/build-sources', 'POST'],
      [origin + '/ping', 'POST'],
      [origin + '/build', 'GET'],
      [origin + '/build-sources', 'PUT'],
      [origin + '/build/other', 'POST'],
      [origin + '/build?query=1', 'POST'],
      [origin + '/ping#fragment', 'GET'],
    ]) {
      expect((await send(url, { method })).status).toBe(403);
    }
    expect(dispatch).not.toHaveBeenCalled();
    const ping = new Request(origin + '/ping', { headers: { authorization: 'caller' } });
    await send(ping);
    expect(ping.headers.get('authorization')).toBe('caller');
  });

  it('authorizes version checks and builds without forwarding credentials to the admission callback', async () => {
    const checked: string[] = [];
    const authorize = brokerAuthorizer(credential);
    const send = brokerTransport(origin, credential, async (input, init) => {
      const request = new Request(input, init);
      expect(authorize(request.headers.get('authorization'))).toBe(true);
      expect(request.redirect).toBe('error');
      checked.push(new URL(request.url).pathname);
      if (request.method === 'GET') return new Response(null, { status: 204, headers: { 'x-mosetta-builder': 'v1' } });
      expect(request.headers.get('x-mosetta-builder')).toBe('v1');
      expect(await request.text()).toBe('archive');
      return new Response('result');
    });
    const coordinator = new HttpBuildCoordinator({ baseUrl: origin, fetchImpl: send, pingTimeoutMs: 0 });
    for (const path of ['/build', '/build-sources'] as const) {
      const response = await coordinator.run({ path, version: 'v1', body: new TextEncoder().encode('archive').buffer }, {
        fetch(request) {
          expect(request.headers.has('authorization')).toBe(false);
          return Promise.resolve(Response.json({ checkedAtMs: Date.now(), deadlineMs: Date.now() + 60_000 }));
        },
      });
      expect(await response.text()).toBe('result');
    }
    expect(checked).toEqual(['/ping', '/build', '/ping', '/build-sources']);
  });

  it('never follows a redirect to another service even when the caller asks to follow', async () => {
    let calls = 0;
    const target = createServer((_req, res) => {
      calls++;
      res.end();
    });
    const broker = createServer();
    try {
      const destination = await listen(target);
      broker.on('request', (_req, res) => res.writeHead(307, { location: destination + '/build' }).end());
      const base = await listen(broker);
      const send = brokerTransport(base, credential, fetch);
      await expect(send(base + '/build', { method: 'POST', body: 'archive', redirect: 'follow' })).rejects.toThrow();
      expect(calls).toBe(0);
    } finally {
      broker.close();
      target.close();
    }
  });
});
