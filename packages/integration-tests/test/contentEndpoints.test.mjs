// Content channel v2: folder-per-entity CRUD + the revision state machine at the
// trust boundary, pinned against the REAL dev-worker content channel — an earlier
// version pinned a node harness double instead of what ships to the user.
// Native-vitest form: the dev worker boots in beforeAll and dies
// in afterAll; every former ✅-phase is a named it() visible to the reporter.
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

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'serverbuild'); // any small buildable root — content lives in contentRoot

describe('content endpoints v2 (real dev worker)', () => {
  const page = { id: 'home', reference: '_ns_demo_t_component_n_main_v_0_0_1', pattern: '/', children: [] };

  let dev = null;
  let contentRoot = '';

  function url(rel) {
    return `${dev.origin}/__mosetta__/content/${rel}`;
  }

  // dev is closed by default: the content channel requires a signature — use the write key
  function sfetch(rel, init) {
    return signedFetch(url(rel), init, dev.keys.write);
  }

  function putJson(rel, json) {
    return sfetch(rel, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(json),
    });
  }

  beforeAll(async () => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-endpoints-'));
    dev = await startDev({ ...nodeBinding, root, port: await freePort(), contentRoot, typecheck: false });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  const DRAFT = 'aaaa11-draft';

  it('lists an empty store and 404s a missing meta', async () => {
    expect(await (await sfetch('pages/')).json()).toEqual([]);
    expect((await sfetch('pages/home/page.json')).status).toBe(404);
  });

  it('creates meta + draft on the two-axis layout', async () => {
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: null, versions: {} })).status).toBe(200);
    expect((await putJson(`pages/home/drafts/${DRAFT}.json`, { ...page, seq: 1 })).status).toBe(200);
    expect(await (await sfetch('pages/')).json()).toEqual(['home']);
    expect(await (await sfetch('pages/home/drafts/')).json(), 'draft ids come from the prefix listing').toEqual([DRAFT]);
    expect(await (await sfetch(`pages/home/drafts/${DRAFT}.json`)).json()).toEqual({ ...page, seq: 1 });
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${DRAFT}.json`)), 'written to source folder').toBe(true);
  });

  it('guards the draft write chain: a save must be the stored seq + 1, else 412', async () => {
    expect((await putJson(`pages/home/drafts/${DRAFT}.json`, { ...page, seq: 3 })).status, 'chain break').toBe(412);
    expect((await putJson(`pages/home/drafts/${DRAFT}.json`, { ...page, seq: 2 })).status, 'the successor').toBe(200);
    expect((await putJson(`pages/home/drafts/${DRAFT}.json`, { ...page })).status, 'no seq at all').toBe(412);
    expect((await putJson('pages/ghost/drafts/aaaa11-ghost.json', { ...page, seq: 1 })).status, 'draft of a missing entity').toBe(404);
  });

  it('protects a published version through version AND meta endpoints', async () => {
    // the publish copy: an unknown rev is writable, the meta write makes it immutable
    expect((await putJson('pages/home/versions/1.json', page)).status).toBe(200);
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } })).status).toBe(200);

    // published version is immutable: no rewrite, no delete
    expect((await putJson('pages/home/versions/1.json', page)).status, 'write to published').toBe(409);
    expect((await sfetch('pages/home/versions/1.json', { method: 'DELETE' })).status, 'delete published').toBe(409);
    // ...and the meta cannot drop it, or record a draft (drafts do not live in the meta)
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: null, versions: {} })).status, 'dropping published').toBe(409);
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published', 2: 'draft' } })).status, 'draft in the meta').toBe(409);
  });

  it('archives on re-publish and rejects resurrection', async () => {
    expect((await putJson('pages/home/versions/2.json', { ...page, pattern: '/v2' })).status).toBe(200);
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } })).status).toBe(200);
    // archived stays archived
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published', 2: 'archived' } })).status, 're-publishing archived').toBe(409);
  });

  it('rejects insane metas: two published, dangling live, bad revision key', async () => {
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published', 3: 'published' } })).status).toBe(409);
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 3, versions: { 1: 'archived', 2: 'published' } })).status).toBe(409);
    expect((await putJson('pages/home/page.json', { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published', x: 'archived' } })).status).toBe(409);
  });

  it('enforces path discipline: traversal, naming, kind mismatch, legacy paths, methods', async () => {
    expect((await putJson('pages/../evil.json', {})).status, 'traversal').toBe(400);
    expect((await putJson('pages/Home/page.json', {})).status, 'non-lowerCamel entity').toBe(400);
    expect((await putJson('pages/home/prefab.json', {})).status, 'meta file must match the kind').toBe(400);
    expect((await putJson('pages/home.json', {})).status, 'legacy flat path').toBe(400);
    expect((await putJson('pages/home/drafts/UPPER.json', {})).status, 'draft ids are lowercase, 6+ chars').toBe(400);
    expect((await sfetch('pages/home/page.json', { method: 'POST', body: '{}' })).status, 'POST').toBe(405);
  });

  it('accepts publish-marker writes as no-ops: the dev listing is derived from the metas', async () => {
    // the repository puts markers on publish (a real store needs them); dev owns the metas and
    // derives the same listing, so a marker write changes nothing and never fails the publish
    const marker = `pages/published/${encodeURIComponent('/')}~home~1`;
    expect((await putJson(marker, {})).status, 'marker PUT accepted').toBe(200);
    expect((await sfetch(marker, { method: 'DELETE' })).status, 'marker DELETE accepted').toBe(200);
    expect((await sfetch(marker)).status, 'a marker has no body of its own').toBe(404);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'published')), 'nothing lands on the disk').toBe(false);
  });

  it('uploads a picture into the public store\'s media folder (write key), serves it at /media/…', async () => {
    const s3 = (rel, init) => signedFetch(`${dev.origin}/__mosetta_s3__/public-code/${rel}`, init, dev.keys.write);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const put = await s3('media/2026/09/x-photo.png', { method: 'PUT', body: png, headers: { 'content-type': 'image/png' } });
    expect(put.status, 'the media folder is the one writable corner of the public store').toBe(200);
    expect(fs.existsSync(path.join(contentRoot, 'media', '2026', '09', 'x-photo.png')), 'landed on the disk').toBe(true);
    const served = await fetch(`${dev.origin}/media/2026/09/x-photo.png`);
    expect(served.status, 'public URL form').toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);
    // artifact zones stay read-only, and an UNSIGNED upload is refused (dev is closed)
    expect((await s3('modules/x.js', { method: 'PUT', body: 'x' })).status).toBe(405);
    expect((await fetch(`${dev.origin}/__mosetta_s3__/public-code/media/y.png`, { method: 'PUT', body: png })).status).toBe(403);
    expect((await s3('media/2026/09/x-photo.png', { method: 'DELETE' })).status).toBe(204);
    expect(fs.existsSync(path.join(contentRoot, 'media', '2026', '09', 'x-photo.png'))).toBe(false);
  });

  it('a video goes up through an address the host signed: exactly that type and size, then served', async () => {
    const clip = Buffer.alloc(4096, 7);
    const ask = await fetch(`${dev.origin}/__mosetta__/media/upload`, {
      method: 'POST', body: JSON.stringify({ name: 'Launch clip.mp4', type: 'video/mp4', size: clip.length }),
    });
    expect(ask.status).toBe(200);
    const { upload, url } = await ask.json();
    // another type or another size than signed is refused by the store
    expect((await fetch(upload.url, { method: 'PUT', headers: { ...upload.headers, 'content-type': 'text/html' }, body: clip })).status).toBe(403);
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: Buffer.alloc(10) })).status).toBe(403);
    expect((await fetch(upload.url, { method: 'PUT', headers: upload.headers, body: clip })).status).toBe(200);
    const served = await fetch(url);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await served.arrayBuffer()).equals(clip)).toBe(true);
    // a type that may not go up gets no address at all
    expect((await fetch(`${dev.origin}/__mosetta__/media/upload`, { method: 'POST', body: JSON.stringify({ name: 'x.html', type: 'text/html', size: 10 }) })).status).toBe(400);
  });

  it('deletes a draft file and then the whole entity', async () => {
    expect((await sfetch(`pages/home/drafts/${DRAFT}.json`, { method: 'DELETE' })).status, 'draft deletable').toBe(200);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home', 'drafts', `${DRAFT}.json`))).toBe(false);
    expect(await (await sfetch('pages/home/drafts/')).json(), 'listing follows').toEqual([]);
    expect((await sfetch('pages/home', { method: 'DELETE' })).status, 'entity deletable').toBe(200);
    expect(fs.existsSync(path.join(contentRoot, 'pages', 'home')), 'entity folder removed').toBe(false);
    expect(await (await sfetch('pages/')).json()).toEqual([]);
  });
});
