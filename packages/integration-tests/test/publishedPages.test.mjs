// Routes arrive as a LISTING of published revisions, not an index. Pinned against the
// live dev provider (which doubles as the content-store adapter):
//  1) the listing is KEYS with the route encoded inside: one request yields the route table,
//     no documents need to be read; drafts do not appear in it;
//  2) a publication is visible WITHOUT a rebuild (routes are read from disk, not from the last
//     build);
//  3) revalidation via a conditional request: same ETag → 304 with no body;
//  4) the document of a published revision is served immutable; a DRAFT document is not served
//     from the public zone at all (404) — drafts live in the private zone;
//  5) the render repository on top of this: route match, one document fetch, 304 does not
//     re-download.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';
import { signedFetch } from './harness/sign.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

// node does not import package TS sources directly — bundle on the fly, like the other tests
async function importTs(entry) {
  const out = await esbuild.build({
    entryPoints: [entry], bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'],
    target: 'es2022', write: false, logLevel: 'silent',
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

function docOf(pattern, extra = {}) {
  return { id: 'x', reference: '@fixture/renderapp@0.0.1/hello/component', pattern, children: [], ...extra };
}

describe('published pages listing', () => {
  let parsePublishedKey = null;
  let dev = null;
  let base = '';
  let contentRoot = '';

  function writeEntity(name, meta, revisions) {
    fs.mkdirSync(path.join(contentRoot, 'pages', name, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(contentRoot, 'pages', name, 'page.json'), JSON.stringify(meta));
    for (const [rev, doc] of Object.entries(revisions)) {
      fs.writeFileSync(path.join(contentRoot, 'pages', name, 'versions', `${rev}.json`), JSON.stringify(doc));
    }
  }

  beforeAll(async () => {
    // the key grammar is SHARED with the provider and the renderer — the test parses
    // with the same grammar
    ({ parsePublishedKey } = await importTs(path.resolve(here, '..', '..', 'content', 'src', 'paths.ts')));

    contentRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-published-')));

    // home: revision 1 archived, live is 2; drafty: draft only (does not enter the routes)
    writeEntity('home', { scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } },
      { 1: docOf('/'), 2: docOf('/') });
    writeEntity('shop', { scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } }, { 1: docOf('/shop/{id}') });
    writeEntity('drafty', { scopeId: 'common', accessVersion: 1, live: null, versions: { 1: 'draft' } }, { 1: docOf('/draft') });
    // Inventory this known resource before bootstrap. Its next publication is a typed runtime
    // mutation; no later filesystem write silently adopts a resource into the local actor.
    writeEntity('extra', { scopeId: 'common', accessVersion: 1, live: null, versions: { 1: 'archived', 2: 'archived' } },
      { 1: docOf('/extra'), 2: docOf('/extra') });

    // against the REAL content channel: the dev worker serves the published listing
    dev = await startDev({ ...nodeBinding, root, contentRoot, port: await freePort(), typecheck: false });
    base = `${dev.origin}/__mosetta__/`;
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('serves the published listing as keys with the route readable without documents', async () => {
    const res = await fetch(`${base}pages/published/`);
    const keys = await res.json();
    const routes = keys.map(parsePublishedKey);
    expect(routes.every(Boolean), `every key parses with the shared grammar: ${keys.join(', ')}`).toBeTruthy();
    expect(routes.map((r) => `${r.pattern}|${r.name}|${r.rev}`).sort(),
      'route, name and revision come straight from the keys').toEqual(['/shop/{id}|shop|1', '/|home|2'].sort());
    expect(keys.some((k) => k.includes('drafty')), 'a page without a published revision does not enter the table').toBe(false);
    expect(keys.some((k) => k.includes('%2Fshop%2F%7Bid%7D')), 'pattern is encoded, the separator is unambiguous').toBeTruthy();
  });

  it('shows a publication in the routes WITHOUT rebuilding the distributive', async () => {
    const session = await devEditorSession(dev);
    const meta = await signedFetch(`${dev.origin}/__mosetta_s3__/content/pages/extra/page.json`, {}, dev.keys.read);
    expect(meta.status).toBe(200);
    const target = JSON.parse(meta.headers.get('x-mosetta-resource-target'));
    expect(target).toMatchObject({ accessVersion: 1 });
    await meta.body?.cancel();
    const command = async (action, input) => {
      const response = await session.fetch('/__mosetta__/content/commands', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }) });
      expect(response.status).toBe(200);
      const result = await response.json(); expect(result.ok).toBe(true); return result;
    };
    const forked = await command('fork', { target, source: { document: docOf('/extra') } });
    expect(await command('publish', { target, draftId: forked.draftId })).toMatchObject({ live: 3 });
    const after = await (await fetch(`${base}pages/published/`)).json();
    expect(after.some((k) => k.includes('~extra~3')), 'a newly published page is visible immediately').toBeTruthy();
  });

  it('revalidates the listing with a conditional request (304)', async () => {
    const fresh = await fetch(`${base}pages/published/`);
    const etag = fresh.headers.get('etag');
    expect(etag, 'the listing carries an ETag').toBeTruthy();
    const revalidated = await fetch(`${base}pages/published/`, { headers: { 'If-None-Match': etag } });
    expect(revalidated.status, 'same ETag → 304 with no body').toBe(304);
  });

  it('serves published/archived documents as immutable and 404s a draft', async () => {
    const live = await fetch(`${base}pages/home/2.json`);
    expect(live.status, 'the live revision document is served').toBe(200);
    expect(live.headers.get('cache-control') ?? '', 'a revision is immutable → immutable').toMatch(/immutable/);
    expect((await live.json()).pattern, 'it is indeed the page document').toBe('/');
    expect((await fetch(`${base}pages/home/1.json`)).status, 'an archived revision is also immutable and available').toBe(200);
    expect((await fetch(`${base}pages/drafty/1.json`)).status, 'a DRAFT is not served from the public zone').toBe(404);
  });

  it('matches pages/published/ markers in the S3 form with the legacy listing', async () => {
    // S3 form — publication markers in the content bucket listing (the content store is
    // closed by default — read with the read key). A prod publication writes real
    // markers, dev synthesizes the same listing from the metas.
    const markers = await (await signedFetch(`${dev.origin}/__mosetta_s3__/content/?prefix=pages/published/`, {}, dev.keys.read)).json();
    expect(
      markers.Contents.map((o) => o.Key.slice('pages/published/'.length)).sort(),
      'the S3 marker list and the legacy listing are the same key set',
    ).toEqual((await (await fetch(`${base}pages/published/`)).json()).sort());
  });

  it('drives the render repository: routes via the provider, a revision document downloads once', async () => {
    // render repository over the PROVIDER MODEL: routes via an honest `list`
    // of `pages/published/` markers, documents by source keys. Providers are the dev registry
    // WITH KEYS: the handles sign requests themselves
    const { PublishedBlueprints } = await importTs(
      path.resolve(here, '..', '..', 'server', 'src', 'PagesRepository.ts'));

    let calls = 0;
    const counting = (input, init) => { calls++; return fetch(input, init); };
    const repo = new PublishedBlueprints({ providers: dev.registry, fetch: counting });
    const first = await repo.routes();
    expect(first.find((r) => r.pattern === '/')?.name, 'the route table is parsed from the marker listing').toBe('home');
    const callsAfterFirst = calls;
    await repo.routes();
    expect(calls, 'a fresh listing costs exactly one request per call (ttl 0)').toBe(callsAfterFirst + 1);
    const doc = await repo.doc('home', 2);
    expect(doc.pattern, 'the document is fetched by the immutable source key').toBe('/');
    const callsAfterDoc = calls;
    await repo.doc('home', 2);
    expect(calls, 'a repeat document of the same revision is not re-requested').toBe(callsAfterDoc);
  });
});
