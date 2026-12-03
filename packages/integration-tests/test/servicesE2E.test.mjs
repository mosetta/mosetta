// A PALETTE TAKEN AS A SERVICE, on pure Node.js: two trusted host configurations share one
// private Root/runtime, each with its own stores. `helper` publishes its palette; `shop` takes it as a service. What is pinned:
//   - connecting is the two hosts' handshake over the network: the shop's owner asks, the helper's
//     own code (`service.install`) decides, the shop confirms the request was its own; the helper
//     keeps the key's hash in its site's database, the shop the key, sealed in its secrets;
//   - the palette's action called at the shop runs at the helper — as the connection, for the
//     person verified by Root — and works on the shop with a finite delegated pass: it lists and calls
//     what was granted, and nothing else;
//   - a streaming action's events come through both hosts as they are sent;
//   - the shop's owner ends it: the call is the shop's own code's again (none), the helper is told.
// Pure Node.js runtime (`node:http` + `NodeProjectDatabase` + `NodeWorkerLoader`).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startS3Fake } from './harness/s3Fake.mjs';
import { startNodeIdentityHosts } from './harness/nodeIdentityHosts.mjs';
import { ServerActionStreamReader } from '../../server-action/src/core/core.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures', 'servicesites');
const cli = path.resolve(here, '..', '..', 'cli', 'bin', 'mosetta.mjs');
const WORK = '@fixture/svchelper@0.0.1/helper/server';
const ORDERS = '@fixture/svcshop@0.0.1/orders/server';
// the CLI runs beside this process's own S3 store: never block the event loop on it
const run = promisify(execFile);


describe('a palette taken as a service: two sites on pure Node.js', () => {
  let s3 = null;
  let hosts = null;
  let tmp = '';
  const sites = {};

  /** a site of its own: its palette built and deployed into its own buckets, its host on pure Node.js */
  async function prepareSite(name, { owner }) {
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
    const releaseRoot = path.join(tmp, name);
    await run(process.execPath, [cli, 'build', '--root', root, '--out', path.join(releaseRoot, 'dist'), '--no-typecheck']);
    await run(process.execPath, [cli, 'deploy', '--root', releaseRoot, '--registry', registryFile]);
    return { name, namespace: `@fixture/svc${name}`, owner, projectId: 'site-' + name,
      text: { PROVIDERS: JSON.stringify(registry), SESSION_SECRET: crypto.randomBytes(32).toString('base64'), SECRETS_KEY: crypto.randomBytes(32).toString('base64') } };

  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-services-'));
    s3 = await startS3Fake({ publicBuckets: ['shop-code', 'helper-code'] });
    const definitions = await Promise.all([
      prepareSite('helper', { owner: 'hana' }),
      prepareSite('shop', { owner: 'ann' }),
    ]);
    hosts = await startNodeIdentityHosts({ sites: definitions, people: ['hana', 'ann', 'stranger'], shared: true });
    Object.assign(sites, hosts.sites);
  }, 300_000);

  afterAll(async () => {
    await hosts?.close();
    await s3?.close();
    if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } }
  });

  const connect = async (login) => sites.shop.ask('/__mosetta__/services', {
    method: 'POST',
    cookie: await sites.shop.cookieOf(login),
    body: { publisher: sites.helper.origin, brand: '@fixture/svchelper', version: '0.0.1', grant: ['@fixture/svcshop/orders'] },
  });
  const callAtShop = async (action, input, login = 'ann') => sites.shop.ask(`/api/server-action/${WORK}/${action}`, { method: 'POST', cookie: await sites.shop.cookieOf(login), body: input });

  it('the helper\'s palette is not the shop\'s code: before it is taken, the shop does not run it', async () => {
    expect((await callAtShop('work', {})).status).not.toBe(200);
  });

  it('the helper says what it offers as a service; the shop\'s editors ask it so', async () => {
    const listed = await (await sites.helper.ask('/api/server-action/')).json();
    expect(listed.services).toEqual([{ brand: '@fixture/svchelper', version: '0.0.1', title: 'Helper', description: 'Works on the shop\'s orders for the person who asks', grant: ['@fixture/svcshop/orders'] }]);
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
    expect(said.service).toMatchObject({ brand: '@fixture/svchelper', publisher: sites.helper.origin, version: '0.0.1', grant: ['@fixture/svcshop/orders'], by: 'ann' });
    expect(said.service).not.toHaveProperty('key');
    expect(said.composed, 'Root attaches the registered publisher palette in primary').toBe(true);
    expect(JSON.stringify(said)).not.toContain('msi_');
    const listed = await (await sites.shop.ask('/__mosetta__/services', { cookie: await sites.shop.cookieOf('ann') })).json();
    expect(listed.services.map((s) => s.brand)).toEqual(['@fixture/svchelper']);
    // Host-only technical connections are sealed in primary SQL, never in project content.
    expect(s3.keys('shop-site', 'secrets/')).toEqual([]);
  });

  it('runs at the helper, for the shop\'s person, and works on the shop within the grant', async () => {
    const res = await callAtShop('work', {});
    const worked = await res.json();
    expect(res.status, JSON.stringify(worked)).toBe(200);
    expect(worked.caller).toMatchObject({ via: 'service', site: sites.shop.origin, kind: 'delegated', person: { id: 'u_ann', via: 'github', login: 'ann', kind: 'delegated', may: expect.arrayContaining([{ projectId: sites.shop.projectId, permission: 'content.read', scopeId: 'common' }]) } });
    expect(worked.caller.person.may.every((one) => one.projectId === sites.shop.projectId && one.permission !== '*'), 'the delegated ceiling is finite and belongs to the consumer').toBe(true);
    expect(worked.site).toBe(sites.shop.origin);
    expect(worked.delegated).toBe(true);
    // the shop's actions as the service sees them: what the grant names
    expect(worked.listed).toEqual([ORDERS]);
    expect(worked.orders).toMatchObject([200, { by: { id: 'u_ann', via: 'github', login: 'ann', kind: 'delegated', may: expect.arrayContaining([{ projectId: sites.shop.projectId, permission: 'content.read', scopeId: 'common' }]) }, orders: ['#1 stickers', '#2 mugs'] }]);
    expect(worked.orders[1].by.through, 'the callback keeps the verified installation delegation').toContain('service:' + worked.caller.installation);
    expect(worked.till, 'what was not granted').toBe(403);
  });

  it('streams a streaming action\'s events through both hosts', async () => {
    const res = await callAtShop('count', { upTo: 3 });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = [];
    const end = await ServerActionStreamReader.read(res.body, (event) => events.push(event));
    expect(end.error).toBeUndefined();
    expect(events).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it('answers only a key the helper gave: a forged one is nobody', async () => {
    const forged = await sites.helper.ask(`/api/server-action/${WORK}/work`, { method: 'POST', body: {}, headers: { authorization: `Bearer msi_ins_${'0'.repeat(32)}.${'A'.repeat(43)}` } });
    expect(forged.status).toBe(401);
  });

  it('ends at the shop\'s owner\'s word: its calls go nowhere any more', async () => {
    const ended = await sites.shop.ask(`/__mosetta__/services?brand=${encodeURIComponent('@fixture/svchelper')}`, { method: 'DELETE', cookie: await sites.shop.cookieOf('ann') });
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
