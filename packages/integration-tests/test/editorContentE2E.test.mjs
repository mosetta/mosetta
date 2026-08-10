// Editor content API e2e: the REAL @distrojs/editor content server module runs in a
// workerd Worker Loader isolate and drives the full revision lifecycle against the dev provider:
//   catalog → createPage → saveDraft (soft warnings) → publish (strict) → immutability → createDraft →
//   re-publish/archive → pattern-conflict rejection → discard → delete → prefab cycle.
// Root = apps/online-store (the editor is its devLibrary), contentRoot = temp dir (empty content store).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { startDev } from '../../cli/src/dev.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..', '..', 'apps', 'online-store');
const FULL = '_ns_distrojs-editor_t_server_n_content_v_0_0_1';

const APP_REF = '_ns_distrojs-editor_t_component_n_page_v_0_0_1';
const CMP_REF = '_ns_distrojs-editor_t_component_n_palette_v_0_0_1';
const UNKNOWN_REF = '_ns_nowhere_t_component_n_ghost_v_9_9_9';

describe('editor content API e2e (real workerd)', () => {
  const page = { id: 'landing', reference: APP_REF, pattern: '/landing', children: [{ id: 'c1', reference: CMP_REF, children: [] }] };

  let dev = null;
  let contentRoot = '';
  let port = 0;

  const call = async (action, input) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/server-action/${FULL}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    return { status: res.status, body: await res.json() };
  };
  const ok = async (action, input) => {
    const { status, body } = await call(action, input);
    assert.equal(status, 200, `${action}: expected 200, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.ok, true, `${action}: expected ok result, got ${JSON.stringify(body)}`);
    return body;
  };
  const domainFail = async (action, input, code) => {
    const { status, body } = await call(action, input);
    assert.equal(status, 200, `${action}: domain failures are structured 200s`);
    assert.equal(body.ok, false, `${action}: expected failure, got ${JSON.stringify(body)}`);
    assert.equal(body.code, code, `${action}: expected code ${code}, got ${body.code} (${body.message})`);
    return body;
  };
  const onDisk = (...rel) => path.join(contentRoot, ...rel);
  const readDisk = (...rel) => JSON.parse(fs.readFileSync(onDisk(...rel), 'utf8'));

  beforeAll(async () => {
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-editorcontent-'));
    port = await freePort();
    // ONE port: dev boots a workerd that serves both render and the content channel —
    // no separate provider or manual spawn anymore
    dev = await startDev({ ...nodeBinding, root, port, contentRoot, typecheck: false });
  }, 120_000);

  afterAll(async () => {
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('lists components with facet pairing (both ways) and a type filter', async () => {
    // catalog: components from the provider's modules.json
    const catalog = await ok('listComponents', {});
    const fulls = catalog.components.map((c) => c.id);
    expect(fulls.includes(CMP_REF), 'editor components are in the catalog').toBe(true);
    expect(fulls.includes('_ns_online-store_t_component_n_fallback_v_0_0_1'), 'app components too').toBe(true);
    expect(catalog.components.every((c) => c.reference.type === 'component'), 'default filter = components').toBe(true);
    // facet pairing BOTH ways: distrojs-ui modules ship real `.editor.tsx` forms →
    // hasEditor=true; modules without a facet (the canvas — the preview-recursion breaker,
    // deliberately unpreviewable) stay false
    const byFull = new Map(catalog.components.map((c) => [c.id, c]));
    expect(byFull.get('_ns_distrojs-editor_t_component_n_canvas_v_0_0_1')?.hasEditor,
      'no editor facet (canvas) → hasEditor=false').toBe(false);
    const uiHeading = byFull.get('_ns_distrojs-ui_t_component_n_heading_v_0_0_1');
    expect(uiHeading, 'distrojs-ui modules joined the app catalog (libraries root)').toBeTruthy();
    expect(uiHeading.hasEditor, 'editor facet shipped → hasEditor=true (pairing positive)').toBe(true);
    const scripts = await ok('listComponents', { types: ['script'] });
    expect(
      scripts.components.some((c) => c.id === '_ns_distrojs-editor_t_script_n_page_v_0_0_1'),
      'type filter works (script facets — the app type is gone)',
    ).toBe(true);
  });

  it('creates a page, soft-saves with warnings, strictly publishes to disk', async () => {
    const created = await ok('createPage', { name: 'landing', page });
    expect(typeof created.draftId, 'creation answers with the first draft id').toBe('string');
    await domainFail('createPage', { name: 'landing', page }, 'ALREADY_EXISTS');

    // input validation is the glue's 400 (zod) — broken reference never reaches the repository
    const bad = await call('createPage', { name: 'other', page: { ...page, reference: 'broken' } });
    expect(bad.status, 'schema-invalid doc → 400 SERVER_ACTION_VALIDATION').toBe(400);
    expect(bad.body.error.code).toBe('SERVER_ACTION_VALIDATION');

    // save is SOFT on references: unknown one → saved with warnings (seq continues the chain)
    const withGhost = { ...page, children: [...page.children, { id: 'g', reference: UNKNOWN_REF, children: [] }] };
    const soft = await ok('savePageDraft', { name: 'landing', draftId: created.draftId, page: { ...withGhost, seq: 2 } });
    expect(soft.warnings.length, 'unknown reference reported as a warning').toBe(1);
    expect(soft.warnings[0].includes(UNKNOWN_REF)).toBe(true);

    // publish is STRICT: the broken reference blocks it
    const blocked = await domainFail('publishPage', { name: 'landing', draftId: created.draftId }, 'PUBLISH_VALIDATION');
    expect(blocked.issues.some((i) => i.includes(UNKNOWN_REF))).toBe(true);

    // fix the draft → publish goes through → live on disk (pure content), the draft became a version
    await ok('savePageDraft', { name: 'landing', draftId: created.draftId, page: { ...page, seq: 3 } });
    expect((await ok('publishPage', { name: 'landing', draftId: created.draftId })).live).toBe(1);
    expect(readDisk('pages', 'landing', 'page.json')).toEqual({ live: 1, versions: { 1: 'published' } });
    expect(readDisk('pages', 'landing', 'versions', '1.json'), 'working fields stripped').toEqual(page);
    expect(fs.existsSync(onDisk('pages', 'landing', 'drafts', `${created.draftId}.json`)), 'the published draft is gone').toBe(false);
  });

  it('guards the write chain and archives the old live on re-publish', async () => {
    // a save that does not continue the stored chain is a CONFLICT (someone else's draft, or a
    // draft that no longer exists) — the fork-or-rollback modal's trigger
    await domainFail('savePageDraft', { name: 'landing', draftId: 'zzzz99-gone', page: { ...page, seq: 5 } }, 'CONFLICT');
    const draft = await ok('createPageDraft', { name: 'landing' });
    expect(draft.page.baseRev, 'the draft remembers the version it forked').toBe(1);
    expect(draft.page.seq, 'a fresh draft starts its chain at 1').toBe(1);
    await domainFail(
      'savePageDraft',
      { name: 'landing', draftId: draft.draftId, page: { ...page, pattern: '/landing-v2', seq: 5 } },
      'CONFLICT',
    );
    await ok('savePageDraft', { name: 'landing', draftId: draft.draftId, page: { ...page, pattern: '/landing-v2', seq: 2 } });
    expect((await ok('publishPage', { name: 'landing', draftId: draft.draftId })).live).toBe(2);
    const meta2 = readDisk('pages', 'landing', 'page.json');
    expect(meta2).toEqual({ live: 2, versions: { 1: 'archived', 2: 'published' } });
    expect((await ok('loadPage', { name: 'landing' })).page.doc.pattern, 'load defaults to live').toBe('/landing-v2');
    expect((await ok('loadPage', { name: 'landing', rev: 1 })).page.doc.pattern, 'history readable').toBe('/landing');
  });

  it('a draft keeps its history through save; publish strips it from the revision', async () => {
    // history is the draft's working memory (EDITOR-UNDO-1): the schema must DECLARE it (zod strips
    // unknown keys — an undeclared field would silently vanish on every save), and publish must
    // shed it — the published revision is immutable and seeds every future draft
    const draft = await ok('createPageDraft', { name: 'landing' });
    const entry = { action: { type: 'settings', nodeId: 'c1' }, before: { ...page, pattern: '/landing-v2' } };
    const undone = { action: { type: 'ssr', nodeId: 'c1' }, after: { ...page, pattern: '/landing-v2' } };
    const edited = { ...page, pattern: '/landing-v2', history: [entry], redo: [undone], seq: 2 };
    await ok('savePageDraft', { name: 'landing', draftId: draft.draftId, page: edited });
    const saved = readDisk('pages', 'landing', 'drafts', `${draft.draftId}.json`);
    expect(saved.history, 'the saved draft carries its history — zod did not strip it').toEqual([entry]);
    expect(saved.redo, 'and its redo list — the undone future is on disk too').toEqual([undone]);

    expect((await ok('publishPage', { name: 'landing', draftId: draft.draftId })).live).toBe(3);
    const published = readDisk('pages', 'landing', 'versions', '3.json');
    expect('history' in published || 'redo' in published, 'the published revision is clean').toBe(false);
    expect('seq' in published || 'createdAt' in published || 'baseRev' in published, 'working fields shed too').toBe(false);
    expect(published.pattern, 'and is otherwise the page that was saved').toBe('/landing-v2');
  });

  let cloneDraftId = '';

  it('rejects a live route-pattern conflict on publish', async () => {
    // pattern uniqueness among OTHER live pages is a strict publish rule
    cloneDraftId = (await ok('createPage', { name: 'clone', page: { ...page, id: 'clone', pattern: '/landing-v2' } })).draftId;
    const conflict = await domainFail('publishPage', { name: 'clone', draftId: cloneDraftId }, 'PUBLISH_VALIDATION');
    expect(conflict.issues.some((i) => i.includes('/landing-v2') && i.includes('landing'))).toBe(true);
  });

  it('discards a draft, deletes an entity, lists what remains with their drafts', async () => {
    await ok('discardPageDraft', { name: 'clone', draftId: cloneDraftId });
    expect(fs.existsSync(onDisk('pages', 'clone', 'drafts', `${cloneDraftId}.json`)), 'discarded draft removed from disk').toBe(false);
    await ok('deletePage', { name: 'clone' });
    expect(fs.existsSync(onDisk('pages', 'clone')), 'entity folder removed').toBe(false);
    const pages = await ok('listPages', {});
    expect(pages.pages.map((p) => p.name)).toEqual(['landing']);
    expect(pages.pages[0].drafts, 'the listing carries the draft summaries (none left here)').toEqual([]);
  });

  it('runs the prefab lifecycle with type in the meta', async () => {
    // prefab lifecycle (same machine, type in the meta)
    const prefab = { root: { id: 'p1', reference: CMP_REF, children: [] } };
    const prefabDraftId = (await ok('createPrefab', { name: 'promo', type: 'unit', prefab })).draftId;
    expect((await ok('publishPrefab', { name: 'promo', draftId: prefabDraftId })).live).toBe(1);
    const loadedPrefab = await ok('loadPrefab', { name: 'promo' });
    expect(loadedPrefab.prefab.doc, 'published prefab is pure content').toEqual(prefab);
    expect(loadedPrefab.prefab.meta.type).toBe('unit');
    expect(readDisk('prefabs', 'promo', 'prefab.json')).toEqual({ live: 1, versions: { 1: 'published' }, type: 'unit' });
    const prefabs = await ok('listPrefabs', {});
    expect(prefabs.prefabs.map((p) => p.name)).toEqual(['promo']);
  });
});
