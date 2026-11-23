// Native local devWorker, real Factory/WorkerLoader, SDK SITE and one private persistent actor.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { killWorkerd, resolveWorkerdBin, spawnWorkerd, writeWorkerdConfig } from '../../cli/src/workerd.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const codeRoot = path.resolve(here, '../../..');
const fixtureDir = path.join(here, 'fixtures/devProjectMemoryNative');
const MEMORY = '_ns_local_t_server_n_memory_v_1_0_0';
const PROBE = '_ns_local_t_server_n_probe_v_1_0_0';
describe('native explicit local project metadata', () => {
  let child, temporary, configuration, origin, signRequest, cookie, notes;
  const read = { accessKeyId: 'SYNTHETICREAD', secretAccessKey: 'synthetic-read' };
  const write = { accessKeyId: 'SYNTHETICWRITE', secretAccessKey: 'synthetic-write' };
  const launch = () => spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: configuration.configPath, port: Number(new URL(origin).port), log: (line) => fs.appendFileSync(path.join(temporary, 'workerd.log'), line + '\n') });
  beforeAll(async () => {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-dev-project-memory-'));
    for (const name of ['pages', 'prefabs', 'media', '.mosetta', 'static/current/public', 'static/current/private']) fs.mkdirSync(path.join(temporary, name), { recursive: true });
    fs.writeFileSync(path.join(temporary, 'config.json'), '{"namespace":"local"}');
    // Legacy bytes are conserved and are not adopted by the new domain actor.
    fs.writeFileSync(path.join(temporary, 'notes.json'), '{"text":"legacy conserved"}');
    fs.writeFileSync(path.join(temporary, 'resources.seed.json'), '[{"id":"legacy"}]');
    fs.writeFileSync(path.join(temporary, 'static/current/public/modules.json'), '[]');
    origin = 'http://127.0.0.1:' + await freePort();
    const providers = [read, write].map((credentials, index) => ({ name: 'dev', store: 'content', intent: index ? 'read-write' : 'read', connector: { transport: 's3', endpoint: origin + '/__mosetta_s3__/', bucket: 'content', credentials } }));
    providers.push({ name: 'dev', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin + '/' } }, { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 'web', url: origin + '/private/' } });
    const catalogue = [];
    for (const [id, entry] of [[MEMORY, path.join(codeRoot, 'packages/editor/tiles/memory/memory.server.ts')], [PROBE, path.join(fixtureDir, 'probe.server.ts')]]) {
      const result = await esbuild.build({ entryPoints: [entry], bundle: true, write: false, platform: 'neutral', mainFields: ['module', 'main'], format: 'esm', target: 'es2022', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }, logLevel: 'silent' });
      const code = result.outputFiles[0].text;
      const integrity = 'sha256-' + Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))).toString('base64');
      const directory = path.join(temporary, 'static/current/private/modules', id); fs.mkdirSync(directory, { recursive: true }); fs.writeFileSync(path.join(directory, id + '.js'), code);
      catalogue.push({ id, dependencies: [], integrity });
    }
    fs.writeFileSync(path.join(temporary, 'static/current/private/modules.json'), JSON.stringify(catalogue));
    const worker = await esbuild.build({ entryPoints: [path.join(codeRoot, 'packages/workerd/src/devWorker.ts')], bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', external: ['cloudflare:workers'], tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }, logLevel: 'silent', metafile: true });
    fs.writeFileSync(path.join(temporary, 'worker-metafile.json'), JSON.stringify(worker.metafile));
    const signer = await esbuild.build({ stdin: { contents: 'export {signRequest} from "' + path.join(codeRoot, 'packages/stores/src/sigv4.ts') + '"', resolveDir: codeRoot }, bundle: true, write: false, platform: 'node', format: 'esm', target: 'es2022', logLevel: 'silent' });
    const signerPath = path.join(temporary, 'sign.mjs'); fs.writeFileSync(signerPath, signer.outputFiles[0].text); ({ signRequest } = await import(pathToFileURL(signerPath).href));
    configuration = writeWorkerdConfig({ workerCode: worker.outputFiles[0].text, port: Number(new URL(origin).port), providerOrigin: origin + '/', staticDir: path.join(temporary, 'static'), appRoot: temporary, contentRoot: temporary, providersJson: JSON.stringify(providers),
      contentProfile: { root: 'a'.repeat(64), bootstrap: 'b'.repeat(96), expiresAtMs: Date.now() + 60_000, stateDir: path.join(temporary, '.mosetta/content-profile/state') } });
    const guardedConfig = fs.readFileSync(configuration.configPath, 'utf8');
    fs.writeFileSync(configuration.configPath, guardedConfig.replaceAll('DevProjectDatabase', 'ProjectDatabase'));
    child = await launch();
    const login = await fetch(origin + '/__mosetta__/dev/session?key=' + 'b'.repeat(96), { redirect: 'manual' }); expect(login.status).toBe(303);
    cookie = login.headers.get('set-cookie').split(';')[0];
    const businessEndpoint = origin + '/api/server-action/' + PROBE + '/business';
    const seeded = await fetch(businessEndpoint, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{"seed":true}' });
    expect(seeded.status).toBe(200); expect(await seeded.json()).toEqual({ row: { value: 'Conserved native business' } });
    await killWorkerd(child); fs.writeFileSync(configuration.configPath, guardedConfig); child = await launch();
    const conserved = await fetch(businessEndpoint, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{"seed":false}' });
    expect(conserved.status).toBe(200); expect(await conserved.json()).toEqual({ row: { value: 'Conserved native business' } });
  }, 60_000);
  afterAll(async () => {
    await killWorkerd(child); if (configuration) fs.rmSync(configuration.dir, { recursive: true, force: true }); if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  });
  const direct = async (action, input, headers = { cookie }) => fetch(origin + '/__mosetta__/project-memory', { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify({ action, input }) });
  const action = async (name, input, headers = { cookie }, module = MEMORY) => {
    const response = await fetch(origin + '/api/server-action/' + module + '/' + name, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(input) });
    const value = await response.json(); expect(response.status, JSON.stringify(value)).toBe(200); return value;
  };
  it('admits WRITE and one-use cookie, rejects READ/forged identity and preserves legacy local files', async () => {
    expect((await direct('readNotes', {}, { 'x-mosetta-identity': '{"kind":"session","may":["*"]}', 'x-mosetta-project-access': '{"projectId":"dev"}' })).status).toBe(403);
    const url = origin + '/__mosetta__/project-memory'; const body = JSON.stringify({ action: 'createNotes', input: { scopeId: 'common', text: 'Native local notes' } });
    const signedRead = await signRequest({ method: 'POST', url, body, credentials: read });
    expect((await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', origin, ...signedRead, cookie } })).status).toBe(403);
    const signedWrite = await signRequest({ method: 'POST', url, body, credentials: write });
    const response = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...signedWrite } }); expect(response.status).toBe(200); notes = await response.json(); expect(notes.ok).toBe(true);
    expect((await fetch(origin + '/__mosetta__/dev/session?key=' + 'b'.repeat(96), { redirect: 'manual' })).status).toBe(403);
    const csrf = await fetch(origin + '/api/server-action/' + MEMORY + '/createNotes', { method: 'POST', headers: { cookie, origin: 'https://other.invalid', 'content-type': 'text/plain' }, body: JSON.stringify({ scopeId: 'common', text: 'Cross-origin replacement' }) });
    expect(csrf.status).toBe(401);
    const getCsrf = await fetch(origin + '/api/server-action/' + PROBE + '/createOnGet', { headers: { cookie, 'sec-fetch-site': 'cross-site' } });
    expect(getCsrf.status).toBe(401);
    const browserRead = await fetch(origin + '/api/server-action/' + PROBE + '/inspect', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
    expect(browserRead.status).toBe(200); expect(await browserRead.json()).toMatchObject({ notes: { notes: { text: 'Native local notes' } } });
    expect(fs.readFileSync(path.join(temporary, 'notes.json'), 'utf8')).toBe('{"text":"legacy conserved"}');
    expect(fs.readFileSync(path.join(temporary, 'resources.seed.json'), 'utf8')).toBe('[{"id":"legacy"}]');
  });
  it('runs actual editor memory actions through Factory, verified private monolith and SITE with no raw credentials', async () => {
    expect(await action('readNotes', {})).toMatchObject({ notes: { target: notes.target, text: 'Native local notes', rev: 1 } });
    expect(await action('writeNotes', { target: notes.target, rev: 1, text: 'Native saved' })).toEqual({ ok: true, target: notes.target, rev: 2 });
    expect(await action('writeNotes', { target: notes.target, rev: 1, text: 'Stale replacement' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    const linked = await action('linkResource', { scopeId: 'common', link: { kind: 'web', url: 'https://example.org/local' } }); expect(linked.ok).toBe(true);
    expect((await action('listResources', {})).resources).toMatchObject([{ target: linked.target }]);
    expect((await action('addJournal', { scopeId: 'common', source: 'assistant', action: 'save', summary: 'Native journal' })).ok).toBe(true);
    expect((await action('readJournal', {})).entries).toMatchObject([{ summary: 'Native journal' }]);
    expect((await action('unlinkResource', { target: linked.target })).ok).toBe(true);
    expect((await action('listResources', {})).resources).toEqual([]);
    expect(await action('business', { seed: true }, { cookie }, PROBE)).toEqual({ row: { value: 'Conserved native business' } });
    const probe = await action('inspect', {}, { cookie: cookie + '; business=retained' }, PROBE);
    expect(probe).toMatchObject({ authorization: null, cookie: 'business=retained', signingQuery: [], notes: { notes: { text: 'Native saved' } } });
    const endpoint = origin + '/api/server-action/' + PROBE + '/inspect'; const body = '{}';
    const signed = await signRequest({ method: 'POST', url: endpoint, body, credentials: write });
    const next = await action('inspect', {}, { ...signed }, PROBE); expect(next.authorization).toBeNull(); expect(next.cookie).toBeNull(); expect(next.calls).toBeGreaterThan(probe.calls);
  });
  it('conserves targets, local sessions and revision CAS after a real workerd restart', async () => {
    await killWorkerd(child); child = await launch();
    expect(await action('readNotes', {})).toMatchObject({ notes: { target: notes.target, text: 'Native saved', rev: 2 } });
    expect(await action('business', { seed: false }, { cookie }, PROBE)).toEqual({ row: { value: 'Conserved native business' } });
    expect(await action('writeNotes', { target: notes.target, rev: 1, text: 'Old revision' })).toMatchObject({ ok: false, code: 'CONFLICT' });
    const moved = await (await direct('move', { kind: 'notes', target: notes.target, scopeId: 'common' })).json(); expect(moved.target).toEqual({ ...notes.target, accessVersion: 2 });
    expect(await action('writeNotes', { target: notes.target, rev: 2, text: 'Old target' })).toMatchObject({ ok: false, code: 'CONFLICT' }); notes = moved;
  });
  it('revokes the same session while a warm SDK call awaits preparation, before its later private callback writes', async () => {
    const response = await fetch(origin + '/api/server-action/' + PROBE + '/waitSave', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ target: notes.target, rev: 2, text: 'Must not commit' }) });
    expect(response.status).toBe(200); const reader = response.body.getReader(); const started = await reader.read(); expect(new TextDecoder().decode(started.value)).toContain('started');
    expect((await fetch(origin + '/__mosetta__/dev/session/revoke', { method: 'POST', headers: { cookie, origin } })).status).toBe(200);
    let tail = ''; while (true) { const chunk = await reader.read(); if (chunk.done) break; tail += new TextDecoder().decode(chunk.value); }
    const errorFrame = tail.split('\n\n').find(frame => frame.startsWith('event: error\n'));
    expect(errorFrame).toBeDefined();
    const error = JSON.parse(errorFrame.split('\n').find(line => line.startsWith('data: ')).slice('data: '.length));
    expect(error).toEqual({ status: 403, code: 'PROJECT_MEMORY_UNAVAILABLE', message: 'The project memory request could not be completed' });
    expect(tail).not.toContain('"ok":true');
    expect((await direct('readNotes', {})).status).toBe(403);
    const url = origin + '/__mosetta__/project-memory'; const body = JSON.stringify({ action: 'readNotes', input: {} });
    const fresh = await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...await signRequest({ method: 'POST', url, body, credentials: write }) } });
    expect(await fresh.json()).toMatchObject({ notes: { text: 'Native saved', rev: 2 } });
  });
  it('keeps unknown metadata locks and mixed legacy app SQL closed after restart without replay or deleting history', async () => {
    await killWorkerd(child);
    const sqliteFiles = (directory) => fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sqliteFiles(path.join(directory, entry.name)) : entry.name.endsWith('.sqlite') ? [path.join(directory, entry.name)] : []);
    let heldMemory = false; let heldBusiness = false;
    for (const file of sqliteFiles(path.join(temporary, '.mosetta'))) {
      const db = new DatabaseSync(file);
      try {
        const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name);
        if (names.includes('dev_memory_state')) {
          const operation = db.prepare('SELECT id FROM dev_memory_operations ORDER BY rowid DESC LIMIT 1').get(); expect(operation).toBeTruthy();
          db.prepare("UPDATE dev_memory_operations SET state='uncertain' WHERE id=?").run(operation.id);
          db.prepare('UPDATE dev_memory_state SET active=? WHERE id=1').run(operation.id); heldMemory = true;
        }
        if (names.includes('local_business')) {
          db.exec("CREATE TABLE editor_journal(summary TEXT); INSERT INTO editor_journal VALUES('Conserved legacy INTERNAL row');"); heldBusiness = true;
        }
      } finally { db.close(); }
    }
    expect(heldMemory).toBe(true); expect(heldBusiness).toBe(true); child = await launch();
    const signedPost = async (path, body) => { const url = origin + path; return fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...await signRequest({ method: 'POST', url, body, credentials: write }) } }); };
    expect((await signedPost('/__mosetta__/project-memory', JSON.stringify({ action: 'readNotes', input: {} }))).status).toBe(503);
    expect((await signedPost('/__mosetta__/project-memory', JSON.stringify({ action: 'addJournal', input: { scopeId: 'common', source: 'editor', action: 'retry', summary: 'Must not replay' } }))).status).toBe(503);
    expect((await signedPost('/__mosetta__/content/commands', JSON.stringify({ action: 'create', input: { kind: 'pages', name: 'blocked', scopeId: 'common', document: {} } }))).status).toBe(503);
    const business = await signedPost('/api/server-action/' + PROBE + '/business', JSON.stringify({ seed: false })); expect(business.status).toBe(500); expect(await business.text()).toContain('LOCAL_DATABASE_INVENTORY_REQUIRED');
    await killWorkerd(child);
    for (const file of sqliteFiles(path.join(temporary, '.mosetta/database'))) {
      const db = new DatabaseSync(file);
      try {
        if (!db.prepare("SELECT name FROM sqlite_schema WHERE name='local_business'").get()) continue;
        expect(db.prepare('SELECT value FROM local_business').get().value).toBe('Conserved native business');
        expect(db.prepare('SELECT summary FROM editor_journal').get().summary).toBe('Conserved legacy INTERNAL row');
      } finally { db.close(); }
    }
  });

});
