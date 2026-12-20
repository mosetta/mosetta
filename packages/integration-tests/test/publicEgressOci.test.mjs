import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
const image = process.env.MOSETTA_TEST_RUNTIME_IMAGE;

const guest = `
  import { connect } from 'cloudflare:sockets';

  export default {
    async fetch(_request, _env, ctx) {
      const { port, bindings } = ctx.props;
      const response = await fetch('http://127.0.0.1:' + port + '/guest');
      await response.body?.cancel();

      let tcpOpened = false;
      try {
        const socket = connect({ hostname: '127.0.0.1', port });
        socket.closed.catch(() => {});
        await socket.opened;
        tcpOpened = true;
        await socket.close();
      } catch {
        // A denied socket may throw during connect or reject the opened promise.
      }

      const result = await bindings.DATABASE.query('SELECT ?', [42]);
      const secret = await bindings.SECRETS.get('DEMO');
      return Response.json({ status: response.status, tcpOpened, value: result.rows[0][0], secret });
    },
  };
`;

const probe = `
  import assert from 'node:assert/strict';
  import { once } from 'node:events';
  import { readFileSync } from 'node:fs';
  import { createServer } from 'node:http';
  import { WorkerdLoader } from '@mosetta/node-host';
  import { startWorkerdHost } from './deploy/vps/single/workerd-entry.mjs';

  setTimeout(() => process.exit(1), 35_000).unref();
  const binary = '/opt/mosetta/workerd';
  const sha256 = readFileSync(binary + '.sha256', 'utf8').trim().split(' ')[0];
  const loader = new WorkerdLoader({ binary, sha256, processes: 1, timeoutMs: 10_000 });
  const calls = [];
  let connections = 0;
  let host;
  const server = createServer((_req, res) => res.end('reachable'));
  server.on('connection', () => { connections++; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    // Loopback remains accessible with --network none. Count TCP connections too,
    // including attempts that never send an HTTP request.
    const { port } = server.address();
    const control = await fetch('http://127.0.0.1:' + port + '/host', { headers: { connection: 'close' } });
    assert.equal(await control.text(), 'reachable');
    assert.equal(connections, 1);
    host = await startWorkerdHost({ PLATFORM_DOMAIN: 'test.invalid' }, loader, { port: 0 });
    const worker = loader.load({
      compatibilityDate: '2026-09-01',
      mainModule: 'probe.js',
      modules: { 'probe.js': ${JSON.stringify(guest)} },
    });
    const bindings = {
      DATABASE: {
        query(sql, params) {
          calls.push([sql, params]);
          return { rows: [[params[0]]] };
        },
      },
      SECRETS: {
        get(key) {
          calls.push(key);
          return 'fixture';
        },
      },
    };
    const handler = worker.getEntrypoint(undefined, { props: { port, bindings } });
    const result = await handler.fetch(new Request('https://test.invalid/check'));
    assert.equal(result.status, 200);
    const reply = await result.json();
    console.log(JSON.stringify({ reply, calls, connections }));
  } finally {
    if (host) await host.close();
    else await loader.dispose();
    server.close();
    server.closeAllConnections();
  }
`;

it.skipIf(!image)('blocks guest loopback HTTP and TCP while allowing scoped database and secret calls', async () => {
  const name = 'mosetta-egress-test-' + randomUUID();
  const args = [
    'run', '--rm', '--pull=never', '--name', name, '--network', 'none', '--read-only',
    '--tmpfs', '/tmp:rw,size=128m', '--entrypoint', 'node', image, '--input-type=module', '--eval', probe,
  ];
  try {
    const { stdout } = await run('docker', args, { timeout: 45_000 });
    expect(JSON.parse(stdout)).toEqual({
      reply: { status: 403, tcpOpened: false, value: 42, secret: 'fixture' },
      calls: [['SELECT ?', [42]], 'DEMO'],
      connections: 1,
    });
  } catch (error) {
    if (error.killed) await run('docker', ['kill', name], { timeout: 5000 }).catch(() => undefined);
    throw error;
  }
}, 60_000);
