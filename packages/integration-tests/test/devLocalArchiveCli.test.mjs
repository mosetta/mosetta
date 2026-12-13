import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { signRequest } from '../../stores/src/sigv4.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { DRAFT, IMG, makeArchiveApp, makeManagedSiteArchive, mediaPath } from './harness/devLocalArchiveFixture.mjs';
import { freePort } from './harness/freePort.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../../cli/bin/mosetta.mjs', import.meta.url));
const modules = fileURLToPath(new URL('../node_modules', import.meta.url));
const integrationRoot = fileURLToPath(new URL('../', import.meta.url));
const contentCommand = '/__mosetta__/content/commands';
const projectMemory = '/__mosetta__/project-memory';

async function runDev(root) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [cli, 'dev', '--root', root, '--port', String(port), '--no-typecheck'], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MOSETTA_DEV_MAX_CPU_MS: '250' },
  });
  const exited = once(child, 'exit');
  const output = [];
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => output.push(chunk.toString()));
  const close = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  try {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
      const status = await fetch(`${origin}/__mosetta_ping__`, { signal: AbortSignal.timeout(1_000) }).then((response) => response.status, () => 0);
      if (status === 204) return { origin, close };
      await delay(100);
    }
    const diagnostic = output.join('').replace(/([?&]key=)[a-f0-9]+/g, '$1[redacted]');
    throw new Error(`The archive fixture's dev server did not start: ${diagnostic}`);
  } catch (error) {
    await close();
    throw error;
  }
}

async function localOwner(root, origin) {
  const filename = path.join(root, '.mosetta', 'content-profile', 'developer-login.url');
  const login = await fetch((await readFile(filename, 'utf8')).trim(), { redirect: 'manual' });
  expect(login.status).toBe(303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const { read: credentials } = JSON.parse(await readFile(path.join(root, '.mosetta/devKeys.json'), 'utf8'));
  const get = (pathname) => fetch(origin + pathname, { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
  return {
    get,
    async content(relative) {
      const url = `${origin}/__mosetta_s3__/content/${relative}`;
      const response = await fetch(url, { headers: await signRequest({ method: 'GET', url, credentials }) });
      expect(response.status, relative).toBe(200);
      return response;
    },
    async json(pathname) {
      const response = await get(pathname);
      expect(response.status, pathname).toBe(200);
      return response.json();
    },
    async send(pathname, action, input) {
      const response = await fetch(origin + pathname, {
        method: 'POST', headers: { cookie, origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
        body: JSON.stringify({ action, input }),
      });
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    },
  };
}

async function assertSsr(origin, route, expected) {
  const response = await fetch(origin + route);
  expect(response.status, route).toBe(200);
  const html = await response.text();
  expect(html).toContain(`<p data-archived-label="yes">${expected}</p>`);
  expect(html).toContain('"ssrRendered":true');
}

it('imports a hosted archive through the CLI and opens it in stock mosetta dev', async () => {
  const root = await mkdtemp(path.join(integrationRoot, '.local-archive-cli-'));
  let server;
  try {
    await makeArchiveApp(root, modules);
    await writeFile(path.join(root, 'site.tar.gz'), await makeManagedSiteArchive());
    const args = [cli, 'import', 'site.tar.gz', '--local', '--root', root];
    const result = await exec(process.execPath, args).catch((error) => {
      throw new Error(`${error.stdout ?? ''}${error.stderr ?? ''}`, { cause: error });
    });
    expect(result.stdout).toContain('2 media files, plus the app database');
    const database = new DatabaseSync(path.join(root, '.mosetta/content-profile/state/archive/database/dev.sqlite'), { readOnly: true });
    try {
      expect(database.prepare('SELECT value FROM app_values').get()).toEqual({ value: 'archived database' });
    } finally {
      database.close();
    }

    server = await runDev(root);
    const { origin } = server;
    await assertSsr(origin, '/', 'Restored homepage');
    await assertSsr(origin, '/about', 'Restored about page');
    const publicImage = await fetch(origin + mediaPath('public-image'));
    expect(publicImage.status).toBe(200);
    expect(Buffer.from(await publicImage.arrayBuffer())).toEqual(IMG);
    expect((await fetch(origin + mediaPath('private-image'))).status).toBe(401);
    expect((await fetch(origin + '/__mosetta__/members')).status).toBe(403);

    const owner = await localOwner(root, origin);
    const privateImage = await owner.get(mediaPath('private-image'));
    expect(privateImage.status).toBe(200);
    expect(Buffer.from(await privateImage.arrayBuffer())).toEqual(IMG);
    expect((await owner.json('/__mosetta__/scopes')).scopes).toContainEqual(expect.objectContaining({ id: 'review', title: 'Review' }));
    expect((await owner.json('/__mosetta__/members')).roles).toContainEqual(expect.objectContaining({
      id: 'reviewer', allowances: [{ permission: 'content.read', scopeId: 'review' }],
    }));
    expect(await owner.json('/__mosetta__/project')).toMatchObject({ editor: true, disabledDistributions: ['example-library'] });

    const metadata = await owner.content('pages/home/page.json');
    expect(await metadata.json()).toMatchObject({ scopeId: 'review', accessVersion: 1, live: 2 });
    const target = JSON.parse(metadata.headers.get('x-mosetta-resource-target'));
    expect(target).toMatchObject({ resourceId: 'home', incarnation: 'inc-home', accessVersion: 1 });
    const fetchContent = async (relative) => (await owner.content(relative)).json();
    expect((await fetchContent('pages/home/versions/1.json')).children[0].settings.label).toBe('Old homepage');
    expect((await fetchContent('prefabs/theme/versions/1.json')).settings.label).toBe('Archived theme settings');
    expect((await fetchContent('prefabs/archiveCard/versions/1.json')).settings.label).toBe('Archived prefab settings');
    const draft = await fetchContent(`pages/home/drafts/${DRAFT}.json`);
    expect(draft).toMatchObject({ baseRev: 2, seq: 4, children: [{ settings: { label: 'Unpublished first cut' } }] });
    expect(await owner.send(contentCommand, 'publish', { target, draftId: DRAFT })).toMatchObject({ ok: true, live: 3 });
    await assertSsr(origin, '/', 'Unpublished first cut');

    const memory = await owner.send(projectMemory, 'readHomeMemory', {});
    expect(memory.notes).toMatchObject({ text: 'Archived project notes', by: 'Archivist', scopeId: 'review', rev: 7 });
    expect(memory.resources).toContainEqual(expect.objectContaining({ title: 'Archived resource', scopeId: 'review' }));
    expect(memory.entries).toContainEqual(expect.objectContaining({ summary: 'Archived journal entry', scopeId: 'review' }));
    await owner.send(projectMemory, 'saveNotes', { target: memory.notes.target, rev: 7, text: 'Edited locally' });

    await server.close();
    server = null;
    await expect(exec(process.execPath, args)).rejects.toMatchObject({ stdout: expect.stringContaining('already has an imported site') });
    server = await runDev(root);
    await assertSsr(server.origin, '/', 'Unpublished first cut');
    const reopened = await localOwner(root, server.origin);
    const saved = await reopened.send(projectMemory, 'readNotes', {});
    expect(saved.notes).toMatchObject({ text: 'Edited locally', rev: 8, scopeId: 'review' });
  } finally {
    await server?.close();
    await rm(root, { force: true, recursive: true });
  }
}, COLD_BUILD_TIMEOUT);
