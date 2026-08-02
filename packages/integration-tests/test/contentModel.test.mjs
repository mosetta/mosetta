// @distrojs/content unit test: zod schema factories + the revision state machine over an
// in-memory transport. Pure node — no provider, no workerd; the e2e counterpart is editorContentE2E.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_ENTRY = path.resolve(here, '..', '..', 'content', 'src', 'content.ts');

describe('@distrojs/content model', () => {
  const APP = '_ns_demo_t_component_n_main_v_0_0_1';
  const CMP = '_ns_demo_t_component_n_hello_v_0_0_1';
  const page = {
    id: 'home',
    reference: APP,
    pattern: '/',
    fallback: CMP,
    children: [{ id: 'n1', reference: CMP, children: [], slot: 'main', settings: { color: 'red' } }],
  };

  // in-memory transport for the repository phase
  class MemTransport {
    constructor() { this.files = new Map(); }
    async read(p) { return this.files.has(p) ? JSON.parse(JSON.stringify(this.files.get(p))) : null; }
    async write(p, json) { this.files.set(p, JSON.parse(JSON.stringify(json))); }
    async list(prefix) {
      const names = new Set();
      for (const k of this.files.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split('/')[0]);
      return [...names].sort();
    }
    async delete(p) {
      this.files.delete(p);
      for (const k of [...this.files.keys()]) if (k.startsWith(`${p}/`)) this.files.delete(k);
    }
  }

  let tmp = '';
  let createContentSchemas = null;
  let ContentRepository = null;
  let ContentError = null;
  let maxRevision = null;
  let z = null;

  const rejects = async (fn, code) => {
    try { await fn(); } catch (e) {
      assert.ok(e instanceof ContentError, `expected ContentError, got ${e}`);
      assert.equal(e.code, code);
      return;
    }
    assert.fail(`expected ContentError(${code})`);
  };

  beforeAll(async () => {
    // bundle the TS package once (same config as buildServerModule) and import it as a real ES module
    const bundle = await esbuild.build({
      entryPoints: [CONTENT_ENTRY],
      bundle: true,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      write: false,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distrojs-contentmodel-'));
    const modFile = path.join(tmp, 'content.mjs');
    fs.writeFileSync(modFile, bundle.outputFiles[0].text);
    const content = await import(pathToFileURL(modFile).href);
    ({ createContentSchemas, ContentRepository, ContentError, maxRevision } = content);

    // zod comes from the server-action package (the same version the isolate glue injects)
    const req = createRequire(path.resolve(here, '..', '..', 'server-action', 'package.json'));
    const zodModule = await import(pathToFileURL(req.resolve('zod')).href);
    z = zodModule.z ?? zodModule.default?.z ?? zodModule.default;
  }, 120_000);

  afterAll(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('validates schemas: canonical refs, tree recursion, page/prefab docs, meta', () => {
    const s = createContentSchemas(z);
    expect(s.pageDoc.safeParse(page).success, 'valid page doc passes').toBe(true);
    expect(s.pageDoc.safeParse({ ...page, reference: 'not-canonical' }).success, 'non-canonical reference rejected').toBe(false);
    expect(s.pageDoc.safeParse({ ...page, pattern: 'no-slash' }).success, 'pattern must start with /').toBe(false);
    expect(
      s.pageDoc.safeParse({ ...page, children: [{ id: 'x', reference: 'broken', children: [] }] }).success,
      'nested node references are validated',
    ).toBe(false);
    expect(s.prefabDoc.safeParse({ root: { id: 'r', reference: CMP, children: [] } }).success, 'valid prefab doc passes').toBe(true);
    expect(s.prefabDoc.safeParse({ attributes: {} }).success, 'prefab requires root').toBe(false);
    expect(s.entityName.safeParse('BadName').success, 'entity names are lowerCamel').toBe(false);
    expect(s.revision.safeParse(0).success, 'revisions are positive ints').toBe(false);
    expect(s.meta.safeParse({ live: null, versions: { 1: 'draft' } }).success, 'meta schema accepts a draft-only meta').toBe(true);
  });

  it('runs the repository machine: create/list/load/saveDraft/createDraft/publish/discard/delete + immutability', async () => {
    const transport = new MemTransport();
    const repo = new ContentRepository(transport);

    // create → rev 1 draft, listed, loadable while nothing is live
    expect(await repo.create('pages', 'home', page)).toBe(1);
    await rejects(() => repo.create('pages', 'home', page), 'ALREADY_EXISTS');
    expect((await repo.list('pages')).map((e) => e.name)).toEqual(['home']);
    expect((await repo.load('pages', 'home')).rev, 'no live yet → newest revision').toBe(1);

    // publish 1 → live; published becomes immutable
    await repo.publish('pages', 'home', 1);
    expect((await repo.load('pages', 'home')).meta.live).toBe(1);
    await rejects(() => repo.saveDraft('pages', 'home', 1, page), 'NOT_A_DRAFT');
    await rejects(() => repo.discardDraft('pages', 'home', 1), 'NOT_A_DRAFT');
    await rejects(() => repo.publish('pages', 'home', 1), 'NOT_A_DRAFT');

    // draft from live → editable copy; publish 2 → live flips, 1 archived
    const draft = await repo.createDraft('pages', 'home');
    expect(draft.rev).toBe(2);
    expect(draft.doc, 'draft copies the source revision').toEqual(page);
    await repo.saveDraft('pages', 'home', 2, { ...page, pattern: '/v2' });
    await repo.publish('pages', 'home', 2);
    const afterPublish = await repo.load('pages', 'home');
    expect(afterPublish.meta.live).toBe(2);
    expect(afterPublish.meta.versions['1']).toBe('archived');
    expect(afterPublish.doc.pattern, 'default load = live').toBe('/v2');
    expect((await repo.load('pages', 'home', 1)).doc.pattern, 'archived revision still readable').toBe('/');

    // draft from an archived revision; discard removes file + meta entry
    const fromOld = await repo.createDraft('pages', 'home', 1);
    expect(fromOld.rev).toBe(3);
    expect(fromOld.doc.pattern, 'copied from the archived source').toBe('/');
    await repo.discardDraft('pages', 'home', 3);
    const afterDiscard = await repo.load('pages', 'home');
    expect(afterDiscard.meta.versions['3']).toBe(undefined);
    expect(await transport.read('pages/home/versions/3.json'), 'discarded draft file removed').toBe(null);
    expect(maxRevision(afterDiscard.meta)).toBe(2);

    // delete entity → gone entirely
    await repo.delete('pages', 'home');
    expect(await repo.list('pages')).toEqual([]);
    await rejects(() => repo.load('pages', 'home'), 'NOT_FOUND');
    await rejects(() => repo.load('pages', 'nope'), 'NOT_FOUND');

    // prefabs: same machine + type in the meta
    const prefab = { root: { id: 'r', reference: CMP, children: [] } };
    await repo.create('prefabs', 'promo', prefab, 'unit');
    const loadedPrefab = await repo.load('prefabs', 'promo');
    expect(loadedPrefab.meta.type).toBe('unit');
    await repo.publish('prefabs', 'promo', 1);
    expect((await repo.load('prefabs', 'promo')).meta.live).toBe(1);
  });
});
