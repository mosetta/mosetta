// THE SITE ISOLATE end to end (ADR-0052), through the dev server and workerd: one isolate renders
// the project's live pages, reading the published content itself — a project prefab expands
// around the page's body, the document form comes from the same place; the set it is composed
// with is the closure of the roots (derived from the live revisions on dev); a page whose blocks
// the roots do not name (a LIBRARY's prefab) asks the runner for them by reference, is replayed
// with them, and the next request finds them in place.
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
const root = path.join(here, 'fixtures', 'editorapp');

const MAIN = '_ns_editorapp_t_component_n_main_v_0_0_1';
const FALLBACK = '_ns_editorapp_t_component_n_fallback_v_0_0_1';
const HEADING = '_ns_mosetta-ui_t_component_n_heading_v_0_0_1';
const TEXT = '_ns_mosetta-ui_t_component_n_text_v_0_0_1';
const OUTLET = '_ns_mosetta-ui_t_component_n_outlet_v_0_0_1';
const VERSIONS = { shared: { react: { singleton: true }, 'react-dom': { singleton: true }, scheduler: { singleton: true }, '@mosetta/di': { singleton: true }, '@mosetta/runtime': { singleton: true } } };

function publish(contentRoot, kind, name, doc) {
  const dir = path.join(contentRoot, kind, name);
  fs.mkdirSync(path.join(dir, 'versions'), { recursive: true });
  fs.writeFileSync(path.join(dir, kind === 'pages' ? 'page.json' : 'prefab.json'), JSON.stringify({ live: 1, versions: { 1: 'published' }, ...(kind === 'prefabs' ? { type: 'unit' } : {}) }));
  fs.writeFileSync(path.join(dir, 'versions', '1.json'), JSON.stringify(doc));
}

describe('the site isolate', () => {
  let dev = null;
  let contentRoot = '';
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
      children: [{ id: 'f', reference: '_ns_editorapp_t_prefab_n_frame_v_live', children: [
        { id: 't', reference: TEXT, settings: { text: 'Inside the frame' }, children: [] },
      ] }],
    });
    // a LIBRARY's prefab (the editor's workbench frame): its blocks are no page's or prefab's of
    // the project, so the roots do not name them
    publish(contentRoot, 'pages', 'sitewb', {
      id: 'sitewb', reference: MAIN, pattern: '/site-wb', fallback: FALLBACK, ssr: true, settings: { versions: VERSIONS },
      children: [{ id: 'wb', reference: '_ns_mosetta-editor_t_prefab_n_workbench_v_live', children: [] }],
    });
    dev = await startDev({ ...nodeBinding, root, contentRoot, port: await freePort(), typecheck: false });
  }, 120_000);

  afterAll(async () => {
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('the roots are derived from the live revisions: a page\'s root and server-rendered modules, a prefab\'s blocks', async () => {
    const res = await signedFetch(`${dev.origin}/__mosetta_s3__/content/roots.json`, {}, dev.keys.read);
    expect(res.status).toBe(200);
    const roots = await res.json();
    expect(roots.pages.framed).toEqual({ root: MAIN, refs: [FALLBACK, MAIN, TEXT].sort() });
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
    expect(html, 'the library prefab\'s block is on the page').toContain('data-mosetta-node="wb/workbench-shell"');
    const second = await get('/site-wb');
    expect(second.status).toBe(200);
    expect(second.headers.get('server-timing') ?? '', 'learned once, in place from then on').not.toContain('recompose');
    // and the other pages of the site are still served (by the site with what it learned)
    expect((await get('/framed')).status).toBe(200);
  });
});
