// A PALETTE TAKEN AS A SERVICE, on real workerd: two sites, each on a host of its own (hostWorker.ts),
// each with its own stores. `helper` publishes its palette; `shop` takes it as a service. What is pinned:
//   - connecting is the two hosts' handshake over the network: the shop's owner asks, the helper's
//     own code (`service.install`) decides, the shop confirms the request was its own; the helper
//     keeps the key's hash in its site's database, the shop the key, sealed in its secrets;
//   - the palette's action called at the shop runs at the helper — as the connection, for the
//     person in the shop's words — and works on the shop with a delegation: it lists and calls
//     what was granted, and nothing else;
//   - a streaming action's events come through both hosts as they are sent;
//   - the shop's owner ends it: the call is the shop's own code's again (none), the helper is told.
// Real workerd (the Worker Loader is workerd's) — spawned, so not in the node-only run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkerdBin, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { freePort } from './harness/freePort.mjs';
import { startS3Fake } from './harness/s3Fake.mjs';
import { bundleHostWorker, writeHostConfig } from './harness/hostWorker.mjs';
import { readServerActionStream } from '../../server-action/src/core/core.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'servicesites');
const cli = path.resolve(here, '..', '..', 'cli', 'bin', 'mosetta.mjs');
const WORK = '_ns_helper_t_server_n_helper_v_0_0_1';
const ORDERS = '_ns_shop_t_server_n_orders_v_0_0_1';
// the CLI runs beside this process's own S3 store: never block the event loop on it
const run = promisify(execFile);

/** the hosts' own session signing — the same code they verify with */
async function sessions() {
  const out = await esbuild.build({
    entryPoints: [path.resolve(here, '..', '..', 'cloudflare', 'src', 'session.ts')],
    bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

describe('a palette taken as a service: two sites on workerd', () => {
  let s3 = null;
  let tmp = '';
  const sites = {};
  const children = [];
  const dirs = [];

  /** a site of its own: its palette built and deployed into its own buckets, its host on workerd */
  async function startSite(name, { editors, workerCode }) {
    const credentials = { accessKeyId: `${name}-key`, secretAccessKey: crypto.randomBytes(24).toString('hex') };
    const s3Of = (bucket) => ({ transport: 's3', endpoint: `${s3.origin}/`, bucket, credentials });
    const registry = [
      { name: 'cdn', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${s3.origin}/${name}-code/` } },
      { name: 'cdn-upload', store: 'public-code', intent: 'read-write', connector: s3Of(`${name}-code`) },
      { name: 'private', store: 'private-code', intent: 'read-write', connector: s3Of(`${name}-private`) },
      { name: 'content', store: 'content', intent: 'read-write', connector: s3Of(`${name}-site`) },
    ];
    const registryFile = path.join(tmp, `${name}.providers.json`);
    fs.writeFileSync(registryFile, JSON.stringify(registry));
    const root = path.join(fixtures, name);
    await run(process.execPath, [cli, 'build', '--root', root, '--no-typecheck']);
    await run(process.execPath, [cli, 'deploy', '--root', root, '--registry', registryFile]);
    const port = await freePort();
    const secret = crypto.randomBytes(32).toString('base64');
    const config = writeHostConfig({
      workerCode,
      port,
      text: { PROVIDERS: JSON.stringify(registry), SESSION_SECRET: secret, SECRETS_KEY: crypto.randomBytes(32).toString('base64'), EDITORS: editors },
    });
    dirs.push(config.dir);
    children.push(await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port }));
    const { signSession, SESSION_COOKIE } = await sessions();
    const origin = `http://127.0.0.1:${port}`;
    return {
      origin,
      cookieOf: async (login) => `${SESSION_COOKIE}=${await signSession({ sub: login, via: 'github', login }, secret)}`,
      ask: (pathname, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(`${origin}${pathname}`, {
        method,
        headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    };
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-services-'));
    s3 = await startS3Fake({ publicBuckets: ['shop-code', 'helper-code'] });
    const workerCode = (await bundleHostWorker()).code;
    const [helper, shop] = await Promise.all([
      startSite('helper', { editors: 'hana', workerCode }),
      startSite('shop', { editors: 'ann', workerCode }),
    ]);
    Object.assign(sites, { helper, shop });
  }, 300_000);

  afterAll(async () => {
    // SIGKILL: workerd occasionally survives SIGTERM and its stdio pipes then keep node alive forever
    for (const child of children) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    await s3?.close();
    for (const d of [...dirs, tmp]) if (d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  const connect = async (login) => sites.shop.ask('/__mosetta__/services', {
    method: 'POST',
    cookie: await sites.shop.cookieOf(login),
    body: { publisher: sites.helper.origin, brand: 'helper', version: '0.0.1', grant: ['shop/orders'] },
  });
  const callAtShop = async (action, input, login = 'ann') => sites.shop.ask(`/api/server-action/${WORK}/${action}`, { method: 'POST', cookie: await sites.shop.cookieOf(login), body: input });

  it('the helper\'s palette is not the shop\'s code: before it is taken, the shop does not run it', async () => {
    expect((await callAtShop('work', {})).status).not.toBe(200);
  });

  it('the helper says what it offers as a service; the shop\'s editors ask it so', async () => {
    const listed = await (await sites.helper.ask('/api/server-action/')).json();
    expect(listed.services).toEqual([{ brand: 'helper', version: '0.0.1', title: 'Helper', description: 'Works on the shop\'s orders for the person who asks', grant: ['shop/orders'] }]);
    const asked = await sites.shop.ask(`/__mosetta__/services?publisher=${encodeURIComponent(sites.helper.origin)}`, { cookie: await sites.shop.cookieOf('ann') });
    expect(await asked.json()).toEqual({ publisher: sites.helper.origin, offered: listed.services });
    // the shop offers nothing: it publishes no service
    expect((await (await sites.shop.ask('/api/server-action/')).json()).services).toBeUndefined();
  });

  it('is taken by the shop\'s owner in the hosts\' handshake; the shop keeps the key where no code reads it', async () => {
    expect((await connect('stranger')).status, 'not an editor of the shop').toBe(403);
    const res = await connect('ann');
    const said = await res.json();
    expect(res.status, JSON.stringify(said)).toBe(200);
    expect(said.service).toMatchObject({ brand: 'helper', publisher: sites.helper.origin, version: '0.0.1', grant: ['shop/orders'], by: 'ann' });
    expect(said.service).not.toHaveProperty('key');
    expect(said.composed, 'a host of its own keeps no composition to add its blocks to').toBe(false);
    const listed = await (await sites.shop.ask('/__mosetta__/services', { cookie: await sites.shop.cookieOf('ann') })).json();
    expect(listed.services.map((s) => s.brand)).toEqual(['helper']);
    // sealed in the shop's own store: the key is in no file in the clear
    const kept = s3.keys('shop-site', 'secrets/').map((key) => s3.text('shop-site', key)).join('\n');
    expect(kept).toContain('SERVICE_HELPER');
    expect(kept).not.toContain('msi_');
  });

  it('runs at the helper, for the shop\'s person, and works on the shop within the grant', async () => {
    const res = await callAtShop('work', {});
    const worked = await res.json();
    expect(res.status, JSON.stringify(worked)).toBe(200);
    expect(worked.caller).toMatchObject({ via: 'service', site: sites.shop.origin, person: { id: 'ann', via: 'github', login: 'ann', may: [{ projectId: 'site', permission: '*', scopeId: '*' }] } });
    expect(worked.site).toBe(sites.shop.origin);
    expect(worked.delegated).toBe(true);
    // the shop's actions as the service sees them: what the grant names
    expect(worked.listed).toEqual([ORDERS]);
    expect(worked.orders).toEqual([200, { by: { id: 'ann', via: 'github', login: 'ann', may: [{ projectId: 'site', permission: '*', scopeId: '*' }], service: sites.helper.origin }, orders: ['#1 stickers', '#2 mugs'] }]);
    expect(worked.till, 'what was not granted').toBe(403);
  });

  it('streams a streaming action\'s events through both hosts', async () => {
    const res = await callAtShop('count', { upTo: 3 });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = [];
    const end = await readServerActionStream(res.body, (event) => events.push(event));
    expect(end.error).toBeUndefined();
    expect(events).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it('answers only a key the helper gave: a forged one is nobody', async () => {
    const forged = await sites.helper.ask(`/api/server-action/${WORK}/work`, { method: 'POST', body: {}, headers: { authorization: `Bearer msi_ins_${'0'.repeat(32)}.${'A'.repeat(43)}` } });
    expect(forged.status).toBe(401);
  });

  it('ends at the shop\'s owner\'s word: its calls go nowhere any more', async () => {
    const ended = await sites.shop.ask('/__mosetta__/services?brand=helper', { method: 'DELETE', cookie: await sites.shop.cookieOf('ann') });
    expect(ended.status).toBe(200);
    expect((await callAtShop('work', {})).status, 'no longer a service: the shop has no such code').not.toBe(200);
    const listed = await (await sites.shop.ask('/__mosetta__/services', { cookie: await sites.shop.cookieOf('ann') })).json();
    expect(listed.services).toEqual([]);
  });

  it('is taken again after it ended — a new connection, a new key', async () => {
    expect((await connect('ann')).status).toBe(200);
    expect((await callAtShop('work', {})).status).toBe(200);
  });
});
