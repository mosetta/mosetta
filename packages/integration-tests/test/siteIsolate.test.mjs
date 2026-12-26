// THE SITE ISOLATE end to end, through the dev server and workerd: one isolate renders
// the project's live pages, reading the published content itself — a project prefab expands
// around the page's body, the document form comes from the same place; the set it is composed
// with is the closure of the roots (derived from the live revisions on dev); a page whose blocks
// the roots do not name (a LIBRARY's prefab) asks the runner for them by reference, is replayed
// with them, and the next request finds them in place.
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
import { editorId, KIT_VERSION } from './harness/editorVersion.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'editorapp');

const MAIN = '@fixture/editorapp@0.0.1/main/component';
const FALLBACK = '@fixture/editorapp@0.0.1/fallback/component';
const HEADING = `@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`;
const TEXT = `@mosetta/ui-kit-react@${KIT_VERSION}/text/component`;
const OUTLET = `@mosetta/ui-kit-react@${KIT_VERSION}/outlet/component`;
const EDITOR_ROOT = editorId('component', 'page');
const VERSIONS = { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true }, '@mosetta/di': { singleton: true }, '@mosetta/runtime': { singleton: true } } };

function publish(contentRoot, kind, name, doc) {
  const dir = path.join(contentRoot, kind, name);
  fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(dir, kind === 'pages' ? 'page.json' : 'prefab.json'), JSON.stringify({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' }, ...(kind === 'prefabs' ? { type: 'unit' } : {}) }));
  fs.writeFileSync(path.join(dir, 'versions', '1.json'), JSON.stringify(doc));
}

describe('the site isolate', () => {
  let dev = null;
  let contentRoot = '';
  let session = null;
  const get = (p) => fetch(`${dev.origin}${p}`);

  beforeAll(async () => {
    // the project's content is ONLY what this test publishes: the fixture's own pages place the
    // workbench shell themselves, and the set would hold it before any page asked
    contentRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-site-')));
    // a PROJECT prefab: a heading over an outlet — the page's body lands in the outlet
    publish(contentRoot, 'prefabs', 'frame', {
      root: { id: 'frame', reference: MAIN, children: [
        { id: 'title', reference: HEADING, settings: { text: 'The frame heading', level: 2 }, children: [] },
        { id: 'out', reference: OUTLET, children: [] },
      ] },
    });
    publish(contentRoot, 'pages', 'framed', {
      id: 'framed', reference: MAIN, pattern: '/framed', fallback: FALLBACK, ssr: true, settings: { versions: VERSIONS },
      children: [{ id: 'f', reference: 'editorapp@live/frame/prefab', children: [
        { id: 't', reference: TEXT, settings: { text: 'Inside the frame' }, children: [] },
      ] }],
    });
    // a LIBRARY's prefab (the editor's workbench frame): its blocks are no page's or prefab's of
    // the project, so the roots do not name them
    publish(contentRoot, 'pages', 'sitewb', {
      id: 'sitewb', reference: MAIN, pattern: '/site-wb', fallback: FALLBACK, ssr: true, settings: { versions: VERSIONS },
      children: [{ id: 'wb', reference: '@mosetta/editor@live/workbench/prefab', children: [] }],
    });
    // a page on ANOTHER ROOT — the editor's page root, whose generated ssr facet is another engine:
    // the site of the fixture's root (two pages use it) hands it over
    publish(contentRoot, 'pages', 'editorroot', {
      id: 'editorroot', reference: EDITOR_ROOT, pattern: '/editor-root', ssr: true, settings: { versions: VERSIONS },
      children: [{ id: 'h', reference: HEADING, settings: { text: 'On the editor root', level: 1 }, children: [] }],
    });
    // a DRAFT of the framed page, for the site's preview
    fs.mkdirSync(path.join(contentRoot, 'pages', 'framed', 'drafts'), { recursive: true });
    fs.writeFileSync(path.join(contentRoot, 'pages', 'framed', 'drafts', 'draft-preview1.json'), JSON.stringify({
      id: 'framed', reference: MAIN, pattern: '/framed', fallback: FALLBACK, ssr: true, settings: { versions: VERSIONS },
      children: [{ id: 'd', reference: TEXT, settings: { text: 'Only in the draft' }, children: [] }],
    }));
    dev = await startDev({ ...nodeBinding, root, contentRoot, port: await freePort(), typecheck: false, limits: { maxCpuMs: 5_000 } });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('the roots are derived from the live revisions: a page\'s root and server-rendered modules, a prefab\'s blocks', async () => {
    const res = await signedFetch(`${dev.origin}/__mosetta_s3__/content/roots.json`, {}, dev.keys.read);
    expect(res.status).toBe(200);
    const roots = await res.json();
    expect(roots.pages.framed).toEqual({
      root: MAIN,
      refs: [FALLBACK, MAIN, TEXT].sort(),
      prefabs: ['editorapp@live/frame/prefab'],
    });
    expect(roots.prefabs.frame.refs).toEqual([HEADING, OUTLET].sort());
    expect(roots.pages.sitewb.refs, 'a library prefab names nothing here').toEqual([FALLBACK, MAIN].sort());
  });

  it('renders a page out of the published content: the project prefab expanded around its body, nothing to learn', async () => {
    const res = await get('/framed');
    expect(res.status).toBe(200);
    const timing = res.headers.get('server-timing') ?? '';
    expect(timing, 'everything the page needs was in the set').not.toContain('recompose');
    const html = await res.text();
    expect(html, 'the prefab\'s own block, server-rendered').toContain('The frame heading');
    expect(html, 'the page\'s body inside the outlet').toContain('Inside the frame');
    expect(html, 'the expanded ids').toContain('data-mosetta-node="f/title"');
    expect(html, 'the server rendered it').toContain('"ssrRendered":true');
  });

  it('the document form comes from the same isolate, expanded the same way', async () => {
    const doc = await (await get('/framed?__mosetta_doc=1')).json();
    expect(doc.children.map((c) => c.id)).toEqual(['f/title', 'f/out']);
    expect(doc.children[1].children.map((c) => c.id)).toEqual(['t']);
  });

  it('a page with blocks the set lacks asks for them by reference, is replayed with them, and the next request finds them', async () => {
    const first = await get('/site-wb');
    expect(first.status).toBe(200);
    expect(first.headers.get('server-timing') ?? '', 'the runner learned what the page lacked').toMatch(/recompose;dur=0;desc="learned=[1-9]\d*"/);
    const html = await first.text();
    expect(html).not.toContain('<!--$!-->');
    expect(html, 'the library prefab\'s block is on the page').toContain('data-mosetta-node="wb/workbench-shell"');
    const second = await get('/site-wb');
    expect(second.status).toBe(200);
    expect(second.headers.get('server-timing') ?? '', 'learned once, in place from then on').not.toContain('recompose');
    // and the other pages of the site are still served (by the site with what it learned)
    expect((await get('/framed')).status).toBe(200);
  });

  it('a page of another root\'s engine is handed over to that engine\'s site, and keeps being served there', async () => {
    for (let i = 0; i < 2; i++) {
      const res = await get('/editor-root');
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html, 'rendered on its own root').toContain(`"reference":"${EDITOR_ROOT}"`);
      expect(html).not.toContain('<!--$!-->');
      expect(html.split('<script id="pageContent"')[0], 'by the server').toContain('On the editor root');
    }
    expect((await get('/framed')).status, 'the main engine\'s pages are still its own').toBe(200);
  });

  it('a draft selector and forged local cookies confer no preview access', async () => {
    for (const headers of [{}, { cookie: 'mosetta_dev_content=forged', 'sec-fetch-site': 'same-origin' }]) {
      const denied = await fetch(`${dev.origin}/framed?previewToken=framed.draft-preview1`, { headers });
      expect(denied.status).toBe(404);
      expect(await denied.text()).not.toContain('Only in the draft');
      expect((await fetch(`${dev.origin}/__mosetta__/preview/open?previewToken=framed.draft-preview1&path=/framed`, { headers, redirect: 'manual' })).status).toBe(403);
    }
  });

  it('the preview of a draft is the site\'s too: read per request, never the live page', async () => {
    session = await devEditorSession(dev);
    const opened = await session.fetch('/__mosetta__/preview/open?previewToken=framed.draft-preview1&path=/framed', { redirect: 'manual' });
    expect(opened.status).toBe(302);
    const res = await session.fetch(opened.headers.get('location'));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html, 'the preview mark').toContain('window.__mosettaPreview=true');
    expect(html, 'the draft, server-rendered').toContain('Only in the draft');
    expect(html, 'not the live page').not.toContain('Inside the frame');
  });

  it('a revoked local session cannot reopen or read the draft, while published SSR stays anonymous', async () => {
    expect((await session.fetch('/__mosetta__/dev/session/revoke', { method: 'POST' })).status).toBe(200);
    const denied = await session.fetch('/framed?previewToken=framed.draft-preview1');
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain('Only in the draft');
    expect((await session.fetch('/__mosetta__/preview/open?previewToken=framed.draft-preview1&path=/framed')).status).toBe(403);
    const published = await get('/framed');
    expect(published.status).toBe(200);
    expect(await published.text()).toContain('Inside the frame');
  });

  it('the robots are the site\'s answer', async () => {
    const res = await get('/robots.txt');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Sitemap:');
  });
});
