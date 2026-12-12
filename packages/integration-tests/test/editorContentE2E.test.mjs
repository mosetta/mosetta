// Editor content API e2e: the REAL @mosetta/editor content server module runs in a
// workerd Worker Loader isolate and drives the full revision lifecycle against the dev provider:
//   catalog → createPage → saveDraft (soft warnings) → publish (strict) → immutability → createDraft →
//   re-publish/archive → pattern-conflict rejection → discard → delete → prefab cycle (the same
//   actions with kind: 'prefabs').
// Covered actions:
//   @action:editor.content.list-components @action:editor.content.list-pages
//   @action:editor.content.load-page @action:editor.content.load-page-draft
//   @action:editor.content.create-page @action:editor.content.create-page-draft
//   @action:editor.content.save-page-draft @action:editor.content.publish-page
//   @action:editor.content.discard-page-draft @action:editor.content.delete-page
//   @action:editor.content.published-prefabs @action:editor.content.prefab-trees
// Root = the editorapp fixture (the editor is its devLibrary), contentRoot = temp dir (empty content store).
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './harness/freePort.mjs';
import { startDev } from '../../cli/src/dev.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { editorId, KIT_VERSION } from './harness/editorVersion.mjs';
import { devEditorSession } from './harness/devEditorSession.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'fixtures', 'editorapp');
const FULL = editorId('server', 'content');

const APP_REF = editorId('component', 'page');
const CMP_REF = editorId('component', 'treeView');
const UNKNOWN_REF = 'nowhere@9.9.9/ghost/component';

describe('editor content API e2e (real workerd)', () => {
  const page = { id: 'landing', reference: APP_REF, pattern: '/landing', children: [{ id: 'c1', reference: CMP_REF, children: [] }] };

  let dev = null;
  let contentRoot = '';
  let port = 0;
  let session = null;
  const pinnedTargets = new Map();
  const needsTarget = new Set(['createPageDraft', 'forkPageDraft', 'savePageDraft', 'publishPage', 'discardPageDraft', 'deletePage']);

  const call = async (action, input) => {
    const key = `${input.kind ?? 'pages'}/${input.name}`;
    const target = input.target ?? (needsTarget.has(action) ? pinnedTargets.get(key) : undefined);
    if (needsTarget.has(action)) assert.ok(target, `${action}: use the target returned by create/load/list, without a hidden reload`);
    const res = await session.fetch(`http://127.0.0.1:${port}/api/server-action/${FULL}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(needsTarget.has(action) ? { ...input, target } : input),
    });
    const body = await res.json();
    if (res.status === 200 && body.ok) {
      if (body.target && input.name) pinnedTargets.set(key, Object.freeze({ ...body.target }));
      for (const entry of body.pages ?? []) if (entry.target) pinnedTargets.set(`${input.kind ?? 'pages'}/${entry.name}`, Object.freeze({ ...entry.target }));
      if (action === 'deletePage') pinnedTargets.delete(key);
    }
    return { status: res.status, body };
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
    contentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-editorcontent-'));
    port = await freePort();
    // ONE port: dev boots a workerd that serves both render and the content channel —
    // no separate provider or manual spawn anymore
    dev = await startDev({ ...nodeBinding, root, port, contentRoot, write: true, typecheck: false });
    session = await devEditorSession(dev);
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    await dev?.shutdown();
    try { fs.rmSync(contentRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('lists components with facet pairing (both ways) and a type filter', async () => {
    // catalog: components from the provider's modules.json
    const catalog = await ok('listComponents', {});
    const fulls = catalog.components.map((c) => c.id);
    expect(fulls.includes(CMP_REF), 'editor components are in the catalog').toBe(true);
    expect(fulls.includes('@fixture/editorapp@0.0.1/fallback/component'), 'app components too').toBe(true);
    expect(catalog.components.every((c) => c.reference.type === 'component'), 'default filter = components').toBe(true);
    // facet pairing BOTH ways: @mosetta/ui-kit-react modules ship real `.editor.tsx` forms →
    // hasEditor=true; modules without a facet (the canvas — the preview-recursion breaker,
    // deliberately unpreviewable) stay false
    const byFull = new Map(catalog.components.map((c) => [c.id, c]));
    expect(byFull.get(editorId('component', 'canvas'))?.hasEditor,
      'no editor facet (canvas) → hasEditor=false').toBe(false);
    // the build stamps the tooling's own blocks off the definer they imported: the editor's
    // panels are `internal` (the picker leaves them out), a page root is `isRoot`, a plain block
    // carries neither (absent, not false)
    expect(byFull.get(editorId('component', 'canvas'))?.internal,
      'markInternalTile → internal').toBe(true);
    expect(byFull.get(editorId('component', 'hostFallback'))?.internal,
      'a marked fallback module → internal too').toBe(true);
    expect(byFull.get(editorId('component', 'page'))?.isRoot,
      'defineRootComponentSide → isRoot').toBe(true);
    expect('internal' in byFull.get(`@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`),
      'a plain block is not marked').toBe(false);
    const uiHeading = byFull.get(`@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`);
    expect(uiHeading, '@mosetta/ui-kit-react modules joined the app catalog (exports root)').toBeTruthy();
    expect(uiHeading.hasEditor, 'editor facet shipped → hasEditor=true (pairing positive)').toBe(true);
    const scripts = await ok('listComponents', { types: ['script'] });
    expect(
      scripts.components.some((c) => c.id === editorId('script', 'page')),
      'type filter works (script facets — the app type is gone)',
    ).toBe(true);
  });

  it('creates a page, soft-saves with warnings, strictly publishes to disk', async () => {
    const created = await ok('createPage', { scopeId: 'common', name: 'landing', page });
    expect(typeof created.draftId, 'creation answers with the first draft id').toBe('string');
    await domainFail('createPage', { scopeId: 'common', name: 'landing', page }, 'ALREADY_EXISTS');

    // input validation is the glue's 400 (zod) — broken reference never reaches the repository
    const bad = await call('createPage', { scopeId: 'common', name: 'other', page: { ...page, reference: 'broken' } });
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
    expect(readDisk('pages', 'landing', 'page.json')).toEqual({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' } });
    expect(readDisk('pages', 'landing', 'versions', '1.json'), 'working fields stripped').toEqual(page);
    expect(fs.existsSync(onDisk('pages', 'landing', 'drafts', `${created.draftId}.json`)), 'the published draft is gone').toBe(false);
    // A caller whose list still identifies the consumed draft must get a business result over HTTP.
    await domainFail('loadPageDraft', { name: 'landing', draftId: created.draftId }, 'NO_DRAFT');
    expect((await ok('loadPage', { name: 'landing' })).page.rev).toBe(1);
  });

  it('guards the write chain and archives the old live on re-publish', async () => {
    // a save that does not continue the stored chain is a CONFLICT (someone else's draft, or a
    // draft that no longer exists) — the fork-or-rollback modal's trigger
    await domainFail('savePageDraft', { name: 'landing', draftId: 'zzzz99-gone', page: { ...page, seq: 5 } }, 'CONFLICT');
    const draft = await ok('createPageDraft', { name: 'landing', fromRev: 1 });
    const loadedDraft = (await ok('loadPageDraft', { name: 'landing', draftId: draft.draftId })).draft.doc;
    expect(loadedDraft.baseRev, 'the draft remembers the version it forked').toBe(1);
    expect(loadedDraft.seq, 'a fresh draft starts its chain at 1').toBe(1);
    await domainFail(
      'savePageDraft',
      { name: 'landing', draftId: draft.draftId, page: { ...page, pattern: '/landing-v2', seq: 5 } },
      'CONFLICT',
    );
    await ok('savePageDraft', { name: 'landing', draftId: draft.draftId, page: { ...page, pattern: '/landing-v2', seq: 2 } });
    expect((await ok('publishPage', { name: 'landing', draftId: draft.draftId })).live).toBe(2);
    const meta2 = readDisk('pages', 'landing', 'page.json');
    expect(meta2).toEqual({ scopeId: 'common', accessVersion: 1, live: 2, versions: { 1: 'archived', 2: 'published' } });
    expect((await ok('loadPage', { name: 'landing' })).page.doc.pattern, 'load defaults to live').toBe('/landing-v2');
    expect((await ok('loadPage', { name: 'landing', rev: 1 })).page.doc.pattern, 'history readable').toBe('/landing');
  });

  it('a draft keeps its history through save; publish strips it from the revision', async () => {
    // history is the draft's working memory (EDITOR-UNDO-1): the schema must DECLARE it (zod strips
    // unknown keys — an undeclared field would silently vanish on every save), and publish must
    // shed it — the published revision is immutable and seeds every future draft
    const draft = await ok('createPageDraft', { name: 'landing', fromRev: 2 });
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
    cloneDraftId = (await ok('createPage', { scopeId: 'common', name: 'clone', page: { ...page, id: 'clone', pattern: '/landing-v2' } })).draftId;
    const conflict = await domainFail('publishPage', { name: 'clone', draftId: cloneDraftId }, 'PUBLISH_VALIDATION');
    expect(conflict.issues.some((i) => i.includes('/landing-v2') && i.includes('landing'))).toBe(true);
  });

  it('a draft may hold settings a block does not take; publishing refuses them, naming each', async () => {
    const HEADING = `@mosetta/ui-kit-react@${KIT_VERSION}/heading/component`;
    const probe = (settings) => ({ id: 'settingsProbe', reference: APP_REF, pattern: '/settings-probe', children: [{ id: 'h1', reference: HEADING, settings, children: [] }] });
    const { draftId } = await ok('createPage', { scopeId: 'common', name: 'settingsProbe', page: probe({ text: 'Hi', level: 7, badge: 'new' }) });
    const refused = await domainFail('publishPage', { name: 'settingsProbe', draftId }, 'PUBLISH_VALIDATION');
    expect(refused.issues).toEqual(expect.arrayContaining([
      'h1 (@mosetta/ui-kit-react/heading) › level: must be one of 1, 2, 3, 4, not 7',
      'h1 (@mosetta/ui-kit-react/heading) › badge: is no setting here — there are: text, level, styles',
    ]));
    // a reference stands where the block lets one stand
    await ok('savePageDraft', { name: 'settingsProbe', draftId, page: { ...probe({ text: { $ref: 'i18n/t1' }, level: 2 }), seq: 2 } });
    expect((await ok('publishPage', { name: 'settingsProbe', draftId })).live).toBe(1);
    await ok('deletePage', { name: 'settingsProbe' });
  });

  it('a draft may take blocks from palette drafts; publishing refuses it until it gives them back', async () => {
    const fromDrafts = (extra) => ({ ...page, id: 'fromDrafts', pattern: '/from-drafts', ...extra });
    const { draftId } = await ok('createPage', { scopeId: 'common', name: 'fromDrafts', page: fromDrafts({ previewOverride: '@mosetta/ui-kit-react.heading:2' }) });
    expect(readDisk('pages', 'fromDrafts', 'drafts', `${draftId}.json`).previewOverride, 'the schema keeps the rules').toBe('@mosetta/ui-kit-react.heading:2');
    const refused = await domainFail('publishPage', { name: 'fromDrafts', draftId }, 'PUBLISH_VALIDATION');
    expect(refused.issues.join(' ')).toContain('blocks from drafts (@mosetta/ui-kit-react.heading:2)');
    await ok('savePageDraft', { name: 'fromDrafts', draftId, page: { ...fromDrafts({}), seq: 2 } });
    expect((await ok('publishPage', { name: 'fromDrafts', draftId })).live).toBe(1);
    await ok('deletePage', { name: 'fromDrafts' });
  });

  it('discards a draft, deletes an entity, lists what remains with their drafts', async () => {
    await ok('discardPageDraft', { name: 'clone', draftId: cloneDraftId });
    expect(fs.existsSync(onDisk('pages', 'clone', 'drafts', `${cloneDraftId}.json`)), 'discarded draft removed from disk').toBe(false);
    await ok('deletePage', { name: 'clone' });
    const left = fs.existsSync(onDisk('pages', 'clone'))
      ? fs.readdirSync(onDisk('pages', 'clone'), { recursive: true, withFileTypes: true }).filter((entry) => !entry.isDirectory()) : [];
    expect(left, 'all entity files removed; an empty local directory may remain').toEqual([]);
    const pages = await ok('listPages', {});
    expect(pages.pages.map((p) => p.name)).toEqual(['landing']);
    expect(pages.pages[0].drafts, 'the listing carries the draft summaries (none left here)').toEqual([]);
  });

  it('runs the prefab lifecycle through the same actions: edited as a page, stored as a prefab', async () => {
    // the editor edits a prefab in a page's shape (its root as the page's root); the store keeps a prefab
    const asPage = { id: 'p1', reference: CMP_REF, pattern: '/', children: [], fields: [{ node: 'p1', setting: 'text', label: 'Text' }] };
    const prefabDraftId = (await ok('createPage', { scopeId: 'common', name: 'promo', page: asPage, kind: 'prefabs' })).draftId;
    const draftOnDisk = readDisk('prefabs', 'promo', 'drafts', `${prefabDraftId}.json`);
    expect(draftOnDisk.root, 'stored as a prefab: the root, no route').toEqual({ id: 'p1', reference: CMP_REF, children: [] });
    expect(draftOnDisk.fields).toEqual(asPage.fields);
    expect((await ok('publishPage', { name: 'promo', draftId: prefabDraftId, kind: 'prefabs' })).live).toBe(1);
    expect(readDisk('prefabs', 'promo', 'versions', '1.json'), 'the published prefab is pure content')
      .toEqual({ root: { id: 'p1', reference: CMP_REF, children: [] }, fields: asPage.fields });
    expect(readDisk('prefabs', 'promo', 'prefab.json')).toEqual({ scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' }, type: 'unit' });
    const loaded = await ok('loadPage', { name: 'promo', kind: 'prefabs' });
    expect(loaded.page.doc, 'loaded back in a page\'s shape').toEqual(asPage);
    const prefabs = await ok('listPages', { kind: 'prefabs' });
    expect(prefabs.pages.map((p) => [p.name, p.livePattern])).toEqual([['promo', null]]);
    expect((await ok('listPages', {})).pages.map((p) => p.name), 'the pages listing knows no prefab').not.toContain('promo');
    // a prefab holds no prefab: one level only
    const nested = { ...asPage, children: [{ id: 'n', reference: 'app@live/other/prefab', children: [] }] };
    const again = (await ok('createPageDraft', { name: 'promo', fromRev: 1, kind: 'prefabs' })).draftId;
    await ok('savePageDraft', { name: 'promo', draftId: again, page: { ...nested, seq: 2 }, kind: 'prefabs' });
    const refused = await domainFail('publishPage', { name: 'promo', draftId: again, kind: 'prefabs' }, 'PUBLISH_VALIDATION');
    expect(refused.issues.join(' ')).toContain('a prefab cannot hold a prefab');
    await ok('discardPageDraft', { name: 'promo', draftId: again, kind: 'prefabs' });
  });

  it('a page places the project\'s prefab only once it is published; the trees name the published ones', async () => {
    // the project's namespace is what its content config names (the fixture's: editorapp)
    const draftOnly = (await ok('createPage', { scopeId: 'common', name: 'banner', page: { id: 'b', reference: CMP_REF, pattern: '/', children: [] }, kind: 'prefabs' })).draftId;
    const placing = { id: 'withBanner', reference: CMP_REF, pattern: '/with-banner', children: [
      { id: 'n1', reference: 'editorapp@live/banner/prefab', children: [] },
      { id: 'n2', reference: 'other@live/elsewhere/prefab', children: [] },
    ] };
    const pageDraft = (await ok('createPage', { scopeId: 'common', name: 'withBanner', page: placing })).draftId;
    const refused = await domainFail('publishPage', { name: 'withBanner', draftId: pageDraft }, 'PUBLISH_VALIDATION');
    expect(refused.issues, 'the project\'s own prefab must be live; a library\'s is its own business')
      .toEqual(['the prefab banner is not published']);
    expect((await ok('prefabTrees', { names: ['banner', 'promo'] })).prefabs.map((p) => p.name), 'a draft-only prefab has no tree yet')
      .toEqual(['promo']);
    await ok('publishPage', { name: 'banner', draftId: draftOnly, kind: 'prefabs' });
    const trees = (await ok('prefabTrees', { names: ['banner'] })).prefabs;
    expect(trees.map((p) => [p.name, p.rev, p.doc.id, p.doc.pattern])).toEqual([['banner', 1, 'b', '/']]);
    expect((await ok('publishPage', { name: 'withBanner', draftId: pageDraft })).live).toBe(1);
  });

  it('a new page starts from the site\'s preset — copied, its own blocks in the outlet; a site without one, in its home page\'s frame', async () => {
    const OUTLET = `@mosetta/ui-kit-react@${KIT_VERSION}/outlet/component`;
    // published by the test before: a prefab of the project's
    const FRAME = 'editorapp@live/banner/prefab';
    const own = [{ id: 'hello', reference: CMP_REF, children: [] }];
    const make = async (name, preset = true) => {
      const { draftId, started } = await ok('createPage', { scopeId: 'common', name, page: { id: name, reference: APP_REF, pattern: `/${name}`, children: own }, preset });
      return { started, children: readDisk('pages', name, 'drafts', `${draftId}.json`).children };
    };
    expect(await make('plainOne'), 'nothing to start from: as given').toEqual({ started: undefined, children: own });

    const home = { id: 'home', reference: APP_REF, pattern: '/', children: [{ id: 'site', reference: FRAME, children: [{ id: 'welcome', reference: CMP_REF, children: [] }] }] };
    await ok('publishPage', { name: 'home', draftId: (await ok('createPage', { scopeId: 'common', name: 'home', page: home })).draftId });
    expect(await make('fromHome'), 'the home page\'s frame, without its own blocks').toEqual({ started: 'home', children: [{ id: 'site', reference: FRAME, children: own }] });

    // the preset holds a prefab — it is never placed, only copied — and marks the page's place with an outlet
    const preset = { id: 'preset', reference: APP_REF, pattern: '/', children: [
      { id: 'site', reference: FRAME, children: [{ id: 'top', reference: CMP_REF, children: [] }, { id: 'body', reference: OUTLET, children: [] }] },
    ] };
    const presetDraft = (await ok('createPage', { scopeId: 'common', name: 'pagePreset', page: preset, kind: 'prefabs' })).draftId;
    expect((await ok('publishPage', { name: 'pagePreset', draftId: presetDraft, kind: 'prefabs' })).live).toBe(1);
    expect(await make('fromPreset')).toEqual({ started: 'pagePreset', children: [{ id: 'site', reference: FRAME, children: [{ id: 'top', reference: CMP_REF, children: [] }, ...own] }] });
    expect(await make('notAsked', false), 'not asked: as given').toEqual({ started: undefined, children: own });
    // any other prefab still holds no prefab
    const other = (await ok('createPage', { scopeId: 'common', name: 'nested', page: { ...preset, id: 'n' }, kind: 'prefabs' })).draftId;
    await domainFail('publishPage', { name: 'nested', draftId: other, kind: 'prefabs' }, 'PUBLISH_VALIDATION');
  });
});
