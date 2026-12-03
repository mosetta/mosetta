import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { renderDenoGuardSource } from '../../vps/src/denoGuardTemplate.ts';
import { WarmIsolatePool } from '../../vps/src/isolatePool.ts';

const docker = promisify(execFile);
const edgeImage = process.env.MOSETTA_TEST_EDGE_IMAGE;
const proxy = fileURLToPath(new URL('../../../deploy/vps/public-egress.mjs', import.meta.url));

it.skipIf(!edgeImage)('enforces the real native worker network allowlist while the scoped RPC works', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mosetta-egress-'));
  const name = 'mosetta-egress-test-' + randomUUID();
  const compose = (...args) => docker('docker', ['compose', '-p', name, '-f', join(dir, 'compose.json'), ...args]);
  try {
    mkdirSync(join(dir, 'main'));
    mkdirSync(join(dir, 'user'));
    let opts;
    const pool = new WarmIsolatePool({ host: { createUserWorker: async (created) => { opts = created; return {}; } },
      materializer: { materialize: async () => undefined }, capPort: 9001, isolatesDir: '/fixture', maxWarmIsolates: 1, memoryLimitMb: 128, workerTimeoutMs: 15_000 });
    await pool.getOrCreate('normal-worker', () => ({}), false);
    writeFileSync(join(dir, 'main/index.ts'), `
      Deno.serve(async (req) => {
        const path = new URL(req.url).pathname;
        if (path === '/ready') return new Response('ok');
        if (path === '/__mosetta_vps_cap__' && req.method === 'POST') return new Response('fixture capsule');
        const worker = await EdgeRuntime.userWorkers.create(${JSON.stringify({ ...opts, servicePath: '/fixture/user' })});
        return worker.fetch(req);
      });`);
    writeFileSync(join(dir, 'user/__mosetta_guard.ts'), renderDenoGuardSource({ capPort: 9001, publicReadOrigins: [], publicReadToken: 'fixture' }));
    // This address belongs only to the fixture's static responder. Check the actual operation:
    // Deno.permissions.query() in the pinned Supabase build reports granted for both hosts.
    writeFileSync(join(dir, 'user/index.ts'), `
      import { capFetch } from './__mosetta_guard.ts';
      Deno.serve(async () => {
        const cap = await capFetch({method:'POST'});
        let decision;
        try { const conn = await Deno.connect({hostname:'127.0.0.1',port:9000}); conn.close(); decision = 'allowed'; }
        catch (error) { decision = error.name; }
        return Response.json({ cap: await cap.text(), decision });
      });`);
    writeFileSync(join(dir, 'compose.json'), JSON.stringify({
      services: {
        'public-egress': { image: process.env.MOSETTA_TEST_NODE_IMAGE ?? 'node:24-alpine', command: ['node', '/app/public-egress.mjs'],
          networks: ['egress-link', 'egress-internet'], user: '1000:1000', read_only: true, cap_drop: ['ALL'], security_opt: ['no-new-privileges:true'], volumes: [proxy + ':/app/public-egress.mjs:ro'] },
        'edge-runtime': { image: edgeImage, command: ['start', '--main-service', '/fixture/main', '--port', '9000'], depends_on: ['public-egress'],
          volumes: [dir + ':/fixture:ro'], networks: ['test-edge', 'egress-link'], ports: ['127.0.0.1::9000'] },
      },
      networks: { 'egress-link': { internal: true }, 'egress-internet': {}, 'test-edge': {} },
    }));
    await compose('up', '--detach', '--pull', 'never');
    const address = 'http://' + (await compose('port', 'edge-runtime', '9000')).stdout.trim();
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await fetch(address + '/ready').then((r) => r.ok, () => false)) break;
      await pause(125);
    }
    const result = await fetch(address + '/check', { signal: AbortSignal.timeout(20_000) });
    expect(await result.json()).toEqual({ cap: 'fixture capsule', decision: 'NotCapable' });
  } finally {
    await compose('down', '--volumes').catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
