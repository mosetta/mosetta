// Bring a single-scope, filesystem-backed site through the shared archive HTTP handlers and
// storage service. The test owns the filesystem adapter. Each site is served by stock
// createNodeDevRuntime, with its own local developer session and inventory, after import.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { createMemoryBuildStore, createNodeDevRuntime } from '../../dev-runtime/src/dev-runtime.ts';
import { handleSiteExport, handleSiteImport } from '../../host-platform/src/platform/sitePortabilityHttp.ts';
import { SitePortabilityService } from '../../host-platform/src/siteArchive.ts';
import { REGISTRY_MIGRATIONS } from '../../tenancy/src/migrations.ts';
import { d1Like } from '../../tenancy/test/sqlite.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { buildInMemory } from './harness/memoryApp.mjs';

const ROOT = 'devarchive@1.0.0/main';
const LABEL = 'devarchive@1.0.0/label';
const DEVELOPER_BOOTSTRAP = 'b'.repeat(96);
const IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==', 'base64');
const BUILD_SOURCES = {
  'tiles/main/main.component.tsx': `
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';
export default defineRootComponentSide(defaultReactRoot);
`,
  'tiles/main/main.script.tsx': `
import { startAndMount } from '@mosetta/react/start';
void startAndMount();
`,
  'tiles/label/label.component.tsx': `
import { defineComponentSide, useSettings } from '@mosetta/react';
export default defineComponentSide<{ label?: string }>({
  Component() {
    const { label } = useSettings<{ label?: string }>();
    return <p data-archived-label="yes">{label}</p>;
  },
  defaultSettings() { return { label: 'Default' }; },
});
`,
};

function page(id, pattern, label) {
  return {
    id, pattern, reference: ROOT, ssr: true,
    settings: { versions: { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true }, '@mosetta/di': { singleton: true }, '@mosetta/runtime': { singleton: true } } } },
    children: [{ id: `${id}-label`, reference: LABEL, settings: { label }, children: [] }],
  };
}

const FIXTURE = {
  'config.json': { namespace: 'devarchive' },
  'pages/home/page.json': { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } },
  'pages/home/versions/1.json': page('home', '/', 'Former homepage version'),
  'pages/home/versions/2.json': page('home', '/', 'Archived site homepage'),
  'pages/about/page.json': { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } },
  'pages/about/versions/1.json': page('about', '/about', 'Archived about page'),
  'prefabs/archiveCard/prefab.json': { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } },
  'prefabs/archiveCard/versions/1.json': { id: 'archiveCard', reference: LABEL, settings: { label: 'Preserved prefab settings' }, children: [] },
};

async function writeFile(file, bytes) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
}

const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function localArchiveStore(root) {
  const objectPath = (bucket, key) => {
    const match = /^projects\/(source|target)\/(.*)$/.exec(key);
    if (!match || !['content', 'cdn'].includes(bucket)) throw new Error(`Unknown fixture storage ${bucket}/${key}`);
    return path.join(root, match[1], bucket === 'cdn' ? 'media' : '', match[2]);
  };
  return {
    endpoint: 'https://archive-storage.test/',
    async listAll(bucket, prefix) {
      const folder = objectPath(bucket, prefix);
      const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });
      return entries.filter((entry) => entry.isFile()).flatMap((entry) => {
        const rel = path.relative(folder, path.join(entry.parentPath, entry.name));
        if (bucket === 'content' && (rel.startsWith('media/') || rel.startsWith('.mosetta/'))) return [];
        return [{ key: prefix + rel }];
      });
    },
    async getBytes(bucket, key) {
      const bytes = await fs.readFile(objectPath(bucket, key)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      return bytes && { bytes, etag: digest(bytes), contentType: bucket === 'content' ? 'application/json' : 'image/png' };
    },
    async putSiteFile({ bucket, key, bytes }) {
      await writeFile(objectPath(bucket, key), bytes);
      return digest(bytes);
    },
  };
}

function prepareRegistry(registry) {
  registry.exec('PRAGMA foreign_keys=ON');
  for (const migration of REGISTRY_MIGRATIONS) registry.exec(migration.sql);
  for (const id of ['source', 'target']) {
    registry.prepare(`INSERT INTO projects(id,subdomain,status,ready,mode,namespace,storage_bucket,storage_prefix,created_at)
      VALUES(?,?,'active',1,'shared',?,'content',?,'2026-01-01')`).run(id, id, id === 'source' ? 'devarchive' : 'restored', `projects/${id}/`);
    registry.prepare("INSERT INTO project_scopes(project_id,id,title,title_key,created_at) VALUES(?,'common','Common','common','2026-01-01')").run(id);
    registry.prepare('INSERT INTO project_access_versions(project_id,revision) VALUES(?,1)').run(id);
  }
}

function launch(appRoot, files) {
  return createNodeDevRuntime({
    appRoot,
    buildStore: createMemoryBuildStore(files),
    limits: { maxCpuMs: 5_000 },
    contentProfile: {
      root: digest(appRoot), bootstrap: DEVELOPER_BOOTSTRAP, expiresAtMs: Date.now() + 60_000,
      stateDir: path.join(appRoot, '.mosetta/content-profile'),
    },
  });
}

async function localEditor(runtime) {
  const login = await runtime.fetch(`/__mosetta__/dev/session?key=${DEVELOPER_BOOTSTRAP}`, { redirect: 'manual' });
  expect(login.status).toBe(303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return {
    async read(key) {
      const response = await runtime.fetch('/__mosetta_s3__/content/' + key);
      expect(response.status, key).toBe(200);
      return { data: await response.json(), target: JSON.parse(response.headers.get('x-mosetta-resource-target')) };
    },
    async command(action, input) {
      const response = await runtime.fetch('/__mosetta__/content/commands', {
        method: 'POST', headers: { cookie, origin: runtime.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ action, input }),
      });
      const reply = await response.json();
      expect(response.status, JSON.stringify(reply)).toBe(200);
      expect(reply).toMatchObject({ ok: true });
      return reply;
    },
  };
}

async function expectRendered(runtime, pathname, label) {
  const response = await runtime.fetch(pathname);
  expect(response.status, pathname).toBe(200);
  const marked = await response.text();
  const root = marked.slice(marked.indexOf('<div id="root">'), marked.indexOf('<script id="pageContent"'));
  expect(root).toContain(`<p data-archived-label="yes">${label}</p>`);
  expect(marked).toContain('"ssrRendered":true');
}

it('imports archived local content into a clean Node dev runtime with SSR, media and editable page history', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mosetta-dev-site-archive-'));
  const registry = new DatabaseSync(path.join(root, 'registry.sqlite'));
  let sourceRuntime;
  let targetRuntime;
  try {
    const { files } = await buildInMemory({ ...BUILD_SOURCES, ...Object.fromEntries(Object.entries(FIXTURE).map(([key, data]) => [key, JSON.stringify(data)])) }, {
      brand: 'devarchive', version: '1.0.0',
    });
    await Promise.all(Object.entries(FIXTURE).map(([key, data]) => writeFile(path.join(root, 'source', key), JSON.stringify(data))));
    await writeFile(path.join(root, 'source/media/archive.png'), IMAGE);
    sourceRuntime = await launch(path.join(root, 'source'), files);
    const sourceEditor = await localEditor(sourceRuntime);
    const sourceHome = await sourceEditor.read('pages/home/page.json');
    const { draftId } = await sourceEditor.command('fork', { target: sourceHome.target, source: { revision: 1 } });
    const draftPath = `pages/home/drafts/${draftId}.json`;
    const sourceDraft = await sourceEditor.read(draftPath);
    expect(sourceDraft.data).toMatchObject({ baseRev: 1, seq: 1 });
    await sourceRuntime.close();
    sourceRuntime = null;

    prepareRegistry(registry);
    const service = new SitePortabilityService({
      projectsBucket: 'content', cdnBucket: 'cdn', s3: localArchiveStore(root), sqld: { registryDatabase: () => d1Like(registry) },
      mediaBytesMatchType: (bytes, type) => type === 'image/png' && Buffer.from(bytes).equals(IMAGE),
    });
    const here = {
      async exportSite() { return { filename: 'source.tar.gz', ...await service.exportProject({ id: 'source', subdomain: 'source', namespace: 'devarchive' }) }; },
      async importSite(bytes) {
        const result = await service.importSite(bytes, { targetProjectId: 'target' });
        return { ...result, sourceSubdomain: result.manifest.subdomain };
      },
    };
    const download = await handleSiteExport(new Request('https://archive.test/__mosetta__/site-export'), here, true);
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toBe('attachment; filename="source.tar.gz"');
    const upload = await handleSiteImport(new Request('https://archive.test/__mosetta__/site-import', {
      method: 'POST', body: await download.arrayBuffer(),
    }), here, true);
    const summary = await upload.json();
    expect(upload.status, JSON.stringify(summary)).toBe(200);
    expect(summary).toMatchObject({ ok: true, targetProjectId: 'target', sourceSubdomain: 'source', mediaFilesRestored: 1 });

    targetRuntime = await launch(path.join(root, 'target'), files);
    await expectRendered(targetRuntime, '/', 'Archived site homepage');
    await expectRendered(targetRuntime, '/about', 'Archived about page');
    const media = await targetRuntime.fetch('/media/archive.png');
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await media.arrayBuffer())).toEqual(IMAGE);
    const targetEditor = await localEditor(targetRuntime);
    const targetHome = await targetEditor.read('pages/home/page.json');
    expect(targetHome.data).toEqual(FIXTURE['pages/home/page.json']);
    expect((await targetEditor.read('pages/home/versions/1.json')).data).toEqual(FIXTURE['pages/home/versions/1.json']);
    expect((await targetEditor.read('prefabs/archiveCard/versions/1.json')).data).toEqual(FIXTURE['prefabs/archiveCard/versions/1.json']);
    expect((await targetEditor.read(draftPath)).data).toEqual(sourceDraft.data);
    await targetEditor.command('save', {
      target: targetHome.target, draftId,
      document: { ...sourceDraft.data, seq: 2, children: page('home', '/', 'Edited after restoring').children },
    });
    const published = await targetEditor.command('publish', { target: targetHome.target, draftId });
    expect(published.live).toBe(3);
    await expectRendered(targetRuntime, '/', 'Edited after restoring');
    expect((await targetEditor.read('pages/home/page.json')).data).toMatchObject({ live: 3, versions: { 1: 'archived', 2: 'archived', 3: 'published' } });
  } finally {
    try {
      await Promise.all([sourceRuntime?.close(), targetRuntime?.close()]);
    } finally {
      registry.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}, COLD_BUILD_TIMEOUT);
