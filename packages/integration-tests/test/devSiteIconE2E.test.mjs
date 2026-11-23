import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { writeWorkerdConfig, resolveWorkerdBin, spawnWorkerd, killWorkerd } from '../../cli/src/workerd.mjs';
const actual = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..') + '/';
it('runs typed icon through the real local worker, SITE and persistent domain fences', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-site-icon-native-'));
    let child, cfg;
    const checks = [];
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="red"/></svg>';
    const ICON = '_ns_local_t_server_n_icon_v_1_0_0';
    const REF = '_ns_local_t_component_n_Page_v_1_0_0';
    try {
        for (const rel of ['pages', 'prefabs', 'media', '.mosetta', 'static/current/public', 'static/current/private'])
            fs.mkdirSync(path.join(tmp, rel), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'config.json'), '{"namespace":"local"}');
        fs.writeFileSync(path.join(tmp, 'icon.json'), 'LEGACY ICON CONSERVED');
        const port = await new Promise(resolve => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const value = server.address().port; server.close(() => resolve(value)); }); });
        const origin = 'http://127.0.0.1:' + port;
        const read = { accessKeyId: 'SYNTHETICREAD', secretAccessKey: 'synthetic-read' }, write = { accessKeyId: 'SYNTHETICWRITE', secretAccessKey: 'synthetic-write' };
        const providers = [read, write].map((credentials, index) => ({ name: 'dev', store: 'content', intent: index ? 'read-write' : 'read', connector: { transport: 's3', endpoint: origin + '/__mosetta_s3__/', bucket: 'content', credentials } }));
        providers.push({ name: 'dev', store: 'public-code', intent: 'read', connector: { transport: 'web', url: origin + '/' } }, { name: 'dev', store: 'private-code', intent: 'read', connector: { transport: 'web', url: origin + '/private/' } });
        const options = { bundle: true, write: false, format: 'esm', target: 'es2022', tsconfigRaw: { compilerOptions: { experimentalDecorators: true, useDefineForClassFields: false } }, logLevel: 'silent' };
        const module = await esbuild.build({ ...options, entryPoints: [actual + 'packages/integration-tests/test/fixtures/siteIconDev/icon.server.ts'], platform: 'neutral', mainFields: ['module', 'main'] });
        const code = module.outputFiles[0].text;
        const integrity = 'sha256-' + Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))).toString('base64');
        const directory = path.join(tmp, 'static/current/private/modules', ICON);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, ICON + '.js'), code);
        fs.writeFileSync(path.join(tmp, 'static/current/private/modules.json'), JSON.stringify([{ id: ICON, dependencies: [], integrity }]));
        fs.writeFileSync(path.join(tmp, 'static/current/public/modules.json'), JSON.stringify([{ id: REF, reference: { namespace: 'local', type: 'component', name: 'Page', version: '1.0.0' } }]));
        const built = await esbuild.build({ ...options, entryPoints: [actual + 'packages/workerd/src/devWorker.ts'], platform: 'browser', external: ['cloudflare:workers'] });
        const helper = await esbuild.build({ ...options, stdin: { contents: 'export {signRequest} from ' + JSON.stringify(actual + 'packages/stores/src/sigv4.ts'), resolveDir: actual }, platform: 'node' });
        const helperFile = path.join(tmp, 'sign.mjs');
        fs.writeFileSync(helperFile, helper.outputFiles[0].text);
        const { signRequest } = await import(pathToFileURL(helperFile).href);
        cfg = writeWorkerdConfig({ workerCode: built.outputFiles[0].text, port, providerOrigin: origin + '/', staticDir: path.join(tmp, 'static'), appRoot: tmp, contentRoot: tmp, providersJson: JSON.stringify(providers), contentProfile: { root: 'a'.repeat(64), bootstrap: 'b'.repeat(96), expiresAtMs: Date.now() + 60000, stateDir: path.join(tmp, '.mosetta/content-profile/state') } });
        const launch = () => spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: cfg.configPath, port, log: line => fs.appendFileSync(path.join(tmp, 'workerd.log'), line + '\n') });
        child = await launch();
        const signed = async (pathname, body, credentials = write, method = 'POST') => { const url = origin + pathname; return fetch(url, { method, ...(body === undefined ? {} : { body }), headers: { 'content-type': 'application/json', ...await signRequest({ method, url, body, credentials }) } }); };
        const iconPath = '/__mosetta__/site/icon', body = JSON.stringify({ svg: SVG });
        assert.equal((await fetch(origin + iconPath, { method: 'POST', body })).status, 403);
        assert.equal((await signed(iconPath, body, read)).status, 403);
        assert.equal((await fetch(origin + iconPath, { method: 'POST', headers: { 'x-mosetta-identity': '{"kind":"session","may":["*"]}' }, body })).status, 403);
        checks.push('closed/READ/forged-header denied');
        const opened = await fetch(origin + '/__mosetta__/dev/session?key=' + 'b'.repeat(96), { redirect: 'manual' });
        assert.equal(opened.status, 303);
        const cookie = opened.headers.get('set-cookie').split(';')[0];
        assert.equal((await fetch(origin + iconPath, { method: 'POST', headers: { cookie, origin: 'https://other.invalid', 'content-type': 'application/json' }, body })).status, 403);
        const first = await signed(iconPath, body);
        assert.equal(first.status, 200);
        const result = await first.json();
        assert.match(result.icon, /^\/favicon.ico\?i=[a-f0-9]{12}$/);
        const tag = result.icon.slice(-12);
        checks.push('WRITE principal + strict cookie Origin');
        const get = key => signed('/__mosetta_s3__/content/' + key, undefined, read, 'GET');
        let pointer = await get('icon.json');
        assert.equal(pointer.status, 200);
        assert.equal((await pointer.json()).tag, tag);
        const archive = await (await get('icons/' + tag + '.json')).text();
        assert.ok(archive.includes('<svg'));
        assert.equal((await signed('/__mosetta_s3__/content/icon.json', 'null', write, 'PUT')).status, 403);
        const favicon = await fetch(origin + result.icon);
        assert.equal(favicon.status, 200);
        assert.equal(favicon.headers.get('content-type'), 'image/svg+xml');
        assert.match(await favicon.text(), /<svg/);
        checks.push('fixed managed public icon/archive/favicon visible; raw PUT denied');
        const endpoint = origin + '/api/server-action/' + ICON + '/setIcon';
        const called = await fetch(endpoint, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ remove: true }) });
        const actualResult = await called.json();
        assert.equal(called.status, 200, JSON.stringify(actualResult));
        assert.deepEqual(actualResult, { result: { icon: null }, authorization: null, cookie: null });
        assert.equal(await (await get('icon.json')).text(), 'null');
        assert.equal(await (await get('icons/' + tag + '.json')).text(), archive);
        checks.push('real Factory/WorkerLoader/SITE client callback strips credentials; remove conserves archive');
        const memoryResponse = await signed('/__mosetta__/project-memory', JSON.stringify({ action: 'createNotes', input: { scopeId: 'common', text: 'Native metadata conserved' } }));
        assert.equal(memoryResponse.status, 200);
        const notes = await memoryResponse.json();
        assert.equal(notes.ok, true);
        await killWorkerd(child);
        child = await launch();
        assert.equal(await (await get('icons/' + tag + '.json')).text(), archive);
        assert.equal(fs.readFileSync(path.join(tmp, 'icon.json'), 'utf8'), 'LEGACY ICON CONSERVED');
        assert.equal((await fetch(origin + '/__mosetta__/dev/session?key=' + 'b'.repeat(96), { redirect: 'manual' })).status, 403);
        checks.push('restart conserves archive/bootstrap/legacy APP bytes');
        // Offline fixture injects the same persistent uncertain state produced by lost write replies in the real SQLite unit cases.
        await killWorkerd(child);
        const sqliteFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sqliteFiles(path.join(dir, entry.name)) : entry.name.endsWith('.sqlite') ? [path.join(dir, entry.name)] : []);
        let database;
        for (const file of sqliteFiles(path.join(tmp, '.mosetta'))) {
            const db = new DatabaseSync(file);
            try {
                if (db.prepare("SELECT name FROM sqlite_schema WHERE name='dev_content_state'").get()) {
                    database = file;
                    const state = JSON.parse(db.prepare('SELECT json FROM dev_content_state WHERE id=1').get().json);
                    const operation = state.operations.find(one => one.action === 'site-icon');
                    assert.ok(operation);
                    operation.state = 'uncertain';
                    state.active = operation.id;
                    db.prepare('UPDATE dev_content_state SET json=? WHERE id=1').run(JSON.stringify(state));
                }
            }
            finally {
                db.close();
            }
        }
        assert.ok(database);
        child = await launch();
        assert.equal((await signed(iconPath, body)).status, 503);
        assert.equal((await signed('/__mosetta__/project-memory', JSON.stringify({ action: 'readNotes', input: {} }))).status, 503);
        assert.equal((await fetch(origin + '/__mosetta__/dev/session/revoke', { method: 'POST', headers: { cookie, origin } })).status, 200);
        checks.push('persisted uncertain icon holds metadata and icon after restart; session revoke remains available');
        await killWorkerd(child);
        {
            const db = new DatabaseSync(database);
            try {
                const state = JSON.parse(db.prepare('SELECT json FROM dev_content_state WHERE id=1').get().json);
                state.active = null;
                for (const operation of state.operations)
                    if (operation.state === 'uncertain')
                        operation.state = 'completed';
                db.prepare('UPDATE dev_content_state SET json=? WHERE id=1').run(JSON.stringify(state));
                const operation = db.prepare('SELECT id FROM dev_memory_operations ORDER BY rowid DESC LIMIT 1').get();
                db.prepare("UPDATE dev_memory_operations SET state='uncertain' WHERE id=?").run(operation.id);
                db.prepare('UPDATE dev_memory_state SET active=? WHERE id=1').run(operation.id);
                assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
            }
            finally {
                db.close();
            }
        }
        child = await launch();
        assert.equal((await signed(iconPath, body)).status, 503);
        assert.equal((await signed('/__mosetta__/content/commands', JSON.stringify({ action: 'create', input: { kind: 'pages', name: 'denied', scopeId: 'common', document: {} } }))).status, 503);
        checks.push('persisted uncertain metadata holds icon/content after restart');
        assert.equal(checks.length, 7);
    }
    finally {
        await killWorkerd(child);
        if (cfg)
            fs.rmSync(cfg.dir, { recursive: true, force: true });
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}, 60000);
