import { nativeFixtureFetch } from './harness/nativeFixtureFetch.mjs';
// One native workerd, two real ctx.exports Fetcher hops and one cached SDK action isolate.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { killWorkerd, resolveWorkerdBin, spawnWorkerd, writeWorkerdConfig } from './harness/workerd.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures/serviceBridgeNative');

describe('physical private service invocation and callbacks', () => {
  let child, dir, origin, parents, testTraceDir;
  beforeAll(async () => {
    testTraceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-service-bridge-native-'));
    const action = await esbuild.build({ entryPoints: [path.join(fixtures, 'probe.server.ts')], bundle: true, write: false,
      format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', conditions: ['workerd', 'worker', 'import', 'default'],
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }, logLevel: 'silent' });
    const privateKey = { ...await exportJWK((await generateKeyPair('ES256', { extractable: true })).privateKey), kid: 'native-service-fixture' };
    const source = fs.readFileSync(path.join(fixtures, 'worker.template.txt'), 'utf8')
      .replace('__ACTION_SOURCE__', () => JSON.stringify(action.outputFiles[0].text)).replace('__PRIVATE_JWK__', () => JSON.stringify(privateKey));
    const worker = await esbuild.build({ stdin: { contents: source, resolveDir: here, sourcefile: 'native-service-bridge-fixture.ts', loader: 'ts' }, bundle: true, write: false,
      format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], target: 'es2022', external: ['cloudflare:*'], conditions: ['workerd', 'worker', 'import', 'default'],
      metafile: true, tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }, logLevel: 'silent' });
    fs.writeFileSync(path.join(testTraceDir, 'bundle-meta.json'), JSON.stringify(worker.metafile, null, 2));
    const port = await freePort();
    const configuration = writeWorkerdConfig({ workerCode: worker.outputFiles[0].text, port, providerOrigin: 'https://unused.test/', compatibilityDate: '2026-07-01' });
    dir = configuration.dir;
    let capnp = fs.readFileSync(configuration.configPath, 'utf8');
    capnp = capnp.replace('(name = "LOADER", workerLoader = ()),', '(name = "LOADER", workerLoader = ()),\n'
      + '(name = "IDENTITY_AUTHORITY", service = (name = "main", entrypoint = "FixtureIdentityAuthority")),\n'
      + '(name = "IDENTITY_ISSUER", text = "https://root.test"),\n'
      + '(name = "IDENTITY_AUDIENCE", text = "mosetta:native-service-proof"),');
    fs.writeFileSync(configuration.configPath, capnp);
    fs.writeFileSync(path.join(testTraceDir, 'workerd.log'), '');
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: configuration.configPath, port,
      log: (message) => fs.appendFileSync(path.join(testTraceDir, 'workerd.log'), message + '\n') });
    origin = 'http://127.0.0.1:' + port;
    const seeded = await nativeFixtureFetch(origin + '/seed');
    expect(seeded.status).toBe(200);
    parents = await seeded.json();
  }, 60_000);
  beforeEach(async () => { expect((await nativeFixtureFetch(origin + '/reset')).status).toBe(200); });
  afterAll(async () => {
    await killWorkerd(child);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    if (testTraceDir) fs.rmSync(testTraceDir, { recursive: true, force: true });
  });
  const run = (person, mode, marker) => nativeFixtureFetch(origin + '/run', { method: 'POST', headers: { 'content-type': 'application/json',
    authorization: 'Bearer ' + parents[person].token, cookie: '__Host-mosetta-session=forged-owner-cookie',
    'x-mosetta-identity': '{"id":"forged-owner","may":[{"permission":"*"}]}', 'x-mosetta-site': 'forged-site',
    'x-mosetta-service-person': '{"id":"forged-owner"}', 'x-mosetta-service-code': 'forged-key',
  }, body: JSON.stringify({ mode, marker }) });

  it('keeps two users and child floors distinct through native private hops and the same cached SDK action', async () => {
    const [alice, bob] = await Promise.all([run('alice', 'normal', 'alice-marker'), run('bob', 'normal', 'bob-marker')]);
    expect(alice.status, (await alice.clone().text()).slice(0, 2000)).toBe(200); expect(bob.status, (await bob.clone().text()).slice(0, 2000)).toBe(200);
    const a = await alice.json(); const b = await bob.json();
    expect(a).toMatchObject({ marker: 'alice-marker', first: { status: 200, body: { personId: 'alice', kind: 'delegated', projectId: 'shop-project' } }, code: { status: 200 } });
    expect(b).toMatchObject({ marker: 'bob-marker', first: { status: 200, body: { personId: 'bob', kind: 'delegated', projectId: 'shop-project' } }, code: null, site: { origin: 'https://shop.test' } });
    expect(b.site.code).toBeUndefined();
    expect(a.first.body.tokenId).toBe(a.code.body.tokenId);
    expect(a.first.body.tokenId).toBe(a.caller.tokenId);
    expect(b.first.body.tokenId).toBe(b.caller.tokenId);
    expect(a.first.body.tokenId).not.toBe(b.first.body.tokenId);
    expect(a.first.body.tokenId).not.toBe(parents.alice.tokenId);
    expect(b.first.body.tokenId).not.toBe(parents.bob.tokenId);
    expect(b.first.body.may).not.toContainEqual(expect.objectContaining({ permission: 'code.edit' }));
    expect(b.first.body.may).not.toContainEqual(expect.objectContaining({ scopeId: 'common' }));
    // Under PM-0101 content-addressed keys, alice and bob share one warm workerd isolate (4 total calls)
    // while each invocation receives its own isolated delegated token and capability floor.
    const aliceFirst = Number(alice.headers.get('x-first-module-calls'));
    const bobFirst = Number(bob.headers.get('x-first-module-calls'));
    expect(a.calls).toBeGreaterThan(aliceFirst);
    expect(b.calls).toBeGreaterThan(bobFirst);
    expect(new Set([aliceFirst, bobFirst, a.calls, b.calls])).toEqual(new Set([1, 2, 3, 4]));
    expect(alice.headers.get('x-first-child-id')).toBe(a.caller.tokenId);
    expect(bob.headers.get('x-first-child-id')).toBe(b.caller.tokenId);
  });

  it('gives modules safe metadata and a native callback reference without a transferable bearer or replacement credentials', async () => {
    const response = await run('alice', 'normal', 'safe-metadata');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ transferable: false, moduleAuthorization: null, moduleCookie: null,
      context: { projectId: 'shop-project', scopeIds: ['common', 'blog'] }, site: { origin: 'https://shop.test', code: { api: 'https://api.test', palette: 'shop' } },
      caller: { via: 'service', kind: 'delegated', person: { id: 'alice', login: 'Иван 😀' } },
      blocked: ['origin', 'authorization', 'cookie'], first: { body: { receivedBearer: true, receivedCookie: false, receivedIdentityHeader: false,
        receivedSiteHeader: false, clientAddress: '2001:db8::7', body: { marker: 'safe-metadata', projectId: 'forged-target', userId: 'forged-owner' } } } });
    expect(JSON.stringify(body)).not.toContain(parents.alice.token);
    expect(JSON.stringify(body.caller)).not.toContain('forged-owner');
    expect(JSON.stringify(body.site)).not.toContain('key');
    expect(JSON.stringify(body)).not.toContain('msi_');
  });

  it('rereads a revoked connection on the next callback of the same private service invocation', async () => {
    const response = await run('alice', 'revoke', 'same-child-revocation');
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.first).toMatchObject({ status: 200, body: { personId: 'alice', kind: 'delegated' } });
    expect(body.second).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } });
    expect(body.caller.tokenId).toBe(body.first.body.tokenId);
  });

  it('rejects a malformed explicit bearer through real Root delegation despite an owner cookie', async () => {
    const invalid = await nativeFixtureFetch(origin + '/run', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer mst_legacy',
      cookie: '__Host-mosetta-session=owner-cookie' }, body: JSON.stringify({ mode: 'normal', marker: 'must-not-run' }) });
    expect(invalid.status).toBe(401);
  });
});
