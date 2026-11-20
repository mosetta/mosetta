// Real dev Root commands own managed writes. Both raw storage surfaces remain closed to every client credential.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';
import { signedFetch } from './harness/sign.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'editorapp');

describe('typed content commands and closed raw endpoints (real dev worker)', () => {
  const page = { id: 'home', reference: '_ns_editorapp_t_component_n_main_v_0_0_1', pattern: '/', children: [] };
  let dev = null;
  let session = null;
  let contentRoot = '';
  let target = null;
  let draftId = '';
  const url = (rel) => `${dev.origin}/__mosetta__/content/${rel}`;
  const sfetch = (rel, init) => signedFetch(url(rel), init, dev.keys.read);
  const readDisk = (...rel) => JSON.parse(fs.readFileSync(path.join(contentRoot, ...rel), 'utf8'));
  async function command(action, input) {
    const response = await session.fetch('/__mosetta__/content/commands', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }),
    });
    const body = await response.json();
    expect(response.status, `${action}: ${JSON.stringify(body)}`).toBe(200);
    return body;
  }
  async function ok(action, input) {
    const body = await command(action, input);
    expect(body.ok, `${action}: ${JSON.stringify(body)}`).toBe(true);
    return body;
  }
  async function conflict(action, input, code = 'CONFLICT') {
    const body = await command(action, input);
    expect(body).toMatchObject({ ok: false, code });
  }
  async function rawStatus(rel, init, credential = 'write') {
    const response = credential === 'cookie' ? await session.fetch(url(rel), init)
      : await signedFetch(url(rel), init, dev.keys[credential]);
    const status = response.status; await response.body?.cancel(); return status;
  }
  const rawPut = (rel, document, credential) => rawStatus(rel, { method: 'PUT', body: JSON.stringify(document) }, credential);

  beforeAll(async () => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-endpoints-'));
    dev = await startDev({ ...nodeBinding, root, port: await freePort(), contentRoot, typecheck: false });
    session = await devEditorSession(dev);
  }, COLD_BUILD_TIMEOUT);
  afterAll(async () => {
    await dev?.shutdown(); fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('lists an empty store and 404s a missing meta', async () => {
    expect(await (await sfetch('pages/')).json()).toEqual([]);
    expect((await sfetch('pages/home/page.json')).status).toBe(404);
  });

  it('creates meta and a draft through the typed actor with an explicit saved scope', async () => {
    const created = await ok('create', { kind: 'pages', name: 'home', scopeId: 'common', document: page });
    target = Object.freeze({ ...created.target }); draftId = created.draftId;
    expect(target).toMatchObject({ resourceId: expect.any(String), incarnation: expect.any(String), accessVersion: 1 });
    expect(readDisk('pages', 'home', 'page.json')).toEqual({ scopeId: 'common', accessVersion: 1, live: null, versions: {} });
    expect(await (await sfetch('pages/')).json()).toEqual(['home']);
    expect(await (await sfetch('pages/home/drafts/')).json()).toEqual([draftId]);
    expect(await (await sfetch(`pages/home/drafts/${draftId}.json`)).json()).toMatchObject({ ...page, seq: 1 });
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${draftId}.json`))).toBe(true);
  });

  it('guards the typed save chain and leaves source bytes unchanged after every refused save', async () => {
    const before = fs.readFileSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${draftId}.json`), 'utf8');
    await conflict('save', { target, draftId, document: { ...page, seq: 3 } });
    expect(fs.readFileSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${draftId}.json`), 'utf8')).toBe(before);
    await ok('save', { target, draftId, document: { ...page, seq: 2 } });
    await conflict('save', { target, draftId, document: page });
    expect(readDisk('pages', 'home', 'drafts', `${draftId}.json`).seq).toBe(2);
    await conflict('save', { target: { resourceId: 'missing-resource', incarnation: 'missing-incarnation', accessVersion: 1 }, draftId, document: { ...page, seq: 1 } }, 'NOT_FOUND');
  });

  it('publishes through the saved target and denies raw version/meta mutation under every credential', async () => {
    expect((await ok('publish', { target, draftId })).live).toBe(1);
    const before = readDisk('pages', 'home', 'page.json');
    for (const credential of ['write', 'read', 'cookie']) {
      expect(await rawPut('pages/home/versions/1.json', page, credential)).toBe(403);
      expect(await rawStatus('pages/home/versions/1.json', { method: 'DELETE' }, credential)).toBe(403);
      expect(await rawPut('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: null, versions: {} }, credential)).toBe(403);
      expect(await rawPut('pages/home/page.json', { ...before, versions: { 1: 'published', 2: 'draft' } }, credential)).toBe(403);
    }
    expect(readDisk('pages', 'home', 'page.json')).toEqual(before);
    expect(readDisk('pages', 'home', 'versions', '1.json')).toEqual(page);
  });

  it('archives on typed re-publication and denies raw resurrection without changing history', async () => {
    const forked = await ok('fork', { target, source: { revision: 1 } }); draftId = forked.draftId;
    await ok('save', { target, draftId, document: { ...page, pattern: '/v2', seq: 2 } });
    expect((await ok('publish', { target, draftId })).live).toBe(2);
    expect(readDisk('pages', 'home', 'page.json')).toEqual({ scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } });
    expect(await rawPut('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published', 2: 'archived' } })).toBe(403);
    expect(readDisk('pages', 'home', 'page.json').live).toBe(2);
  });

  it('rejects malformed raw metas before they can alter the authoritative publication', async () => {
    const before = readDisk('pages', 'home', 'page.json');
    for (const document of [
      { ...before, versions: { 1: 'archived', 2: 'published', 3: 'published' } },
      { ...before, live: 3 },
      { ...before, versions: { 1: 'archived', 2: 'published', x: 'archived' } },
    ]) expect(await rawPut('pages/home/page.json', document)).toBe(403);
    expect(readDisk('pages', 'home', 'page.json')).toEqual(before);
  });

  it('denies raw traversal/naming/kind/legacy-path/method writes and validates typed names', async () => {
    for (const key of ['pages/../evil.json', 'pages/Home/page.json', 'pages/home/prefab.json', 'pages/home.json', 'pages/home/drafts/UPPER.json']) {
      expect(await rawPut(key, {}), key).toBe(403);
    }
    expect(await rawStatus('pages/home/page.json', { method: 'POST', body: '{}' })).toBe(403);
    await conflict('create', { kind: 'pages', name: 'Home', scopeId: 'common', document: page }, 'INVALID_INPUT');
    expect(fs.readdirSync(path.join(contentRoot, 'pages'))).not.toContain('Home');
  });

  it('keeps publication markers derived and denies direct marker mutation', async () => {
    const marker = `pages/published/${encodeURIComponent('/')}~home~1`;
    expect(await rawPut(marker, {})).toBe(403);
    expect(await rawStatus(marker, { method: 'DELETE' })).toBe(403);
    expect((await sfetch(marker)).status).toBe(404);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'published'))).toBe(false);
  });

  it('does not advertise a local media uploader and still accepts an ordinary image URL in content', async () => {
    const project = await (await session.fetch('/__mosetta__/project')).json();
    expect(project.capabilities?.media).not.toBe(true);
    const imageUrl = 'https://images.invalid/manual.png';
    const created = await ok('create', { kind: 'pages', name: 'manual', scopeId: 'common', document: { ...page, id: 'manual', pattern: '/manual', settings: { image: imageUrl } } });
    expect(readDisk('pages', 'manual', 'drafts', `${created.draftId}.json`).settings.image).toBe(imageUrl);
    await ok('discard', { target: created.target, draftId: created.draftId });
    await ok('delete', { target: created.target });
  });

  it('reports unavailable media capability without minting a presigned upload or public URL', async () => {
    for (const type of ['video/mp4', 'text/html']) {
      const response = await session.fetch('/__mosetta__/media/upload', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'clip', type, size: 4096 }) });
      expect(response.status).toBe(503);
      const body = await response.json(); expect(body.upload).toBeUndefined(); expect(body.url).toBeUndefined();
    }
  });

  it('discards a saved draft and deletes the entity through typed targets', async () => {
    const forked = await ok('fork', { target, source: { revision: 2 } }); draftId = forked.draftId;
    await ok('discard', { target, draftId });
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${draftId}.json`))).toBe(false);
    expect(await (await sfetch('pages/home/drafts/')).json()).toEqual([]);
    await ok('delete', { target });
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'page.json'))).toBe(false);
    for (const revision of [1, 2]) expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'versions', `${revision}.json`))).toBe(false);
    expect((await sfetch('pages/home/page.json')).status).toBe(404);
    expect(await (await sfetch('pages/')).json()).toEqual([]);
  });
});
