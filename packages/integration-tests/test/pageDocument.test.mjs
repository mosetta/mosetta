// The DOCUMENT form of a page (ADR-0051): the address with the marker answers the envelope the
// html would carry in #pageContent, as json, with the head the protocol writes — what a
// client-side move fetches. The marker stays out of the route's search; what is not a page
// answers as it always did (a plain 404), never as a document.
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { freePort } from './harness/freePort.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'renderapp');

describe('the document form of a page', () => {
  let dev = null;
  let contentRoot = '';

  beforeAll(async () => {
    contentRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-doc-')));
    fs.cpSync(path.join(root, 'pages'), path.join(contentRoot, 'pages'), { recursive: true });
    dev = await startDev({ ...nodeBinding, root, contentRoot, port: await freePort(), typecheck: false });
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    fs.rmSync(contentRoot, { recursive: true, force: true });
  });

  it('answers the page envelope as json, with the head, the route and the catalog slice', async () => {
    const res = await fetch(`${dev.origin}/nav/a?__mosetta_doc=1&tab=2`, { headers: { accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(res.headers.get('x-mosetta-document')).toBe('1');
    const doc = await res.json();
    expect(doc.reference, 'the root module').toBe('_ns_renderfx_t_component_n_main_v_0_0_1');
    expect(doc.children.map((c) => c.id), 'the tree').toEqual(['shared-counter', 'nav-link', 'hello-a']);
    expect(doc.route.pattern).toBe('/nav/a');
    expect(doc.route.path).toBe('/nav/a');
    expect(doc.route.search, 'the marker is the platform\'s, not the page\'s').toEqual({ tab: '2' });
    expect(doc.meta, 'the page\'s words').toMatchObject({ title: 'Nav A' });
    expect(doc.hostBase, 'the host base, as the html stamps it').toMatch(/^http/);
    expect(doc.origin, 'where its blocks call their actions from: the page by its name').toMatch(/^page=[A-Za-z]/);
    expect(doc.ssrRendered, 'nothing was rendered').toBe(false);
    expect(doc.catalog['_ns_renderfx_t_component_n_counter_v_0_0_1']?.integrity, 'the slice of the catalog, with content addresses').toMatch(/^sha256-/);
    expect(doc.head.map((t) => t.key), 'the head the protocol writes').toContain('seo:canonical');
  });

  it('the html form is untouched: the same address without the marker is a page', async () => {
    const res = await fetch(`${dev.origin}/nav/a`);
    expect(res.headers.get('content-type')).toMatch(/^text\/html/);
    const html = await res.text();
    expect(html.includes('id="pageContent"')).toBe(true);
    expect(html.includes('page-a'), 'server-rendered').toBe(true);
  });

  it('what is not a page is not a document: a plain 404, as always', async () => {
    const res = await fetch(`${dev.origin}/nowhere?__mosetta_doc=1`, { headers: { accept: 'application/json' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type') ?? '').not.toMatch(/application\/json/);
  });
});
