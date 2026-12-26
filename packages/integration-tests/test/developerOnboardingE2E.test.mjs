import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { initProject } from '../../cli/src/init.mjs';
import { addTile } from '../../cli/src/add.mjs';
import { ejectWorkbench } from '../../cli/src/eject.mjs';
import {
  DEFAULT_CLOUD_API,
  DEFAULT_CLOUD_CABINET,
  linkPublishTarget,
  publishTargetOf,
} from '../../cli/src/login.mjs';
import { contentPull, contentPush } from '../../cli/src/contentSync.mjs';
import { parseSiteArgs, siteCommand, siteSummaryLines } from '../../cli/src/site.mjs';
import { createMemoryDevRuntime } from '../../dev-runtime/src/dev-runtime.ts';
import { evaluateModule } from '../../cli/src/evaluate.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { buildInMemory } from './harness/memoryApp.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readTreeToMap(rootDir) {
  const files = new Map();
  function walk(rel) {
    const abs = rel ? path.join(rootDir, rel) : rootDir;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(nextRel);
      else files.set(nextRel, fs.readFileSync(path.join(rootDir, nextRel), 'utf8'));
    }
  }
  walk('');
  return files;
}

function contentMapFromFiles(files, brand) {
  const content = new Map();
  for (const [key, value] of files) {
    if (
      key === 'config.json'
      || key.startsWith('pages/')
      || key.startsWith('prefabs/')
      || key.startsWith('media/')
      || key.startsWith('.mosetta/')
    ) {
      content.set(key, value);
    }
  }
  if (!content.has('config.json')) {
    content.set('config.json', JSON.stringify({ namespace: brand }));
  }
  return content;
}

function mcpJsonResponse(id, payload, { sse = false } = {}) {
  const rpc = {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
  };
  if (sse) {
    return new Response(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  return new Response(JSON.stringify(rpc), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function createMockMcpServer({ sites = [], initialPages = {}, initialPrefabs = {} } = {}) {
  const calls = [];
  let nextDraftNum = 1;
  const store = {
    pages: new Map(Object.entries(initialPages)),
    prefabs: new Map(Object.entries(initialPrefabs)),
  };

  function makeTarget(kind, name, accessVersion = 1) {
    return { resourceId: `${kind}:${name}`, incarnation: 'inc-1', accessVersion };
  }

  const fetchImpl = async (input, init) => {
    const req = new Request(input, init);
    expect(req.headers.get('authorization')).toMatch(/^Bearer /);
    const body = await req.json();
    const { id, method, params } = body;
    expect(method).toBe('tools/call');
    const toolName = params.name;
    const args = params.arguments ?? {};
    calls.push({ name: toolName, args });

    if (toolName === 'list_sites') {
      return mcpJsonResponse(id, sites);
    }

    if (toolName === 'list_pages') {
      const kind = args.kind ?? 'pages';
      const list = [...store[kind].values()].map((item) => ({
        name: item.name,
        target: item.target,
        scopeId: item.scopeId,
        live: item.live,
        ...(item.locked ? { locked: true } : {}),
        drafts: [...item.drafts.entries()].map(([draftId, d]) => ({
          draftId,
          seq: d.seq,
          createdAt: '2026-01-01T00:00:00.000Z',
        })),
      }));
      return mcpJsonResponse(id, list);
    }

    if (toolName === 'read_page') {
      const kind = args.kind ?? 'pages';
      const item = store[kind].get(args.name);
      if (!item) {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `not found: ${kind}/${args.name}` }], isError: true },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (args.draftId) {
        const draft = item.drafts.get(args.draftId);
        return mcpJsonResponse(id, {
          name: item.name,
          target: item.target,
          draftId: args.draftId,
          seq: draft.seq,
          ...(args.format === 'full' ? { page: draft.doc } : {}),
        });
      }
      return mcpJsonResponse(id, {
        name: item.name,
        target: item.target,
        rev: item.live,
        live: true,
        page: item.liveDoc,
      });
    }

    if (toolName === 'create_page' || toolName === 'create_prefab') {
      const kind = toolName === 'create_prefab' ? 'prefabs' : 'pages';
      const draftId = `draft-${String(nextDraftNum++).padStart(6, '0')}`;
      const target = makeTarget(kind, args.name, 1);
      const doc = kind === 'prefabs'
        ? {
          id: args.name,
          reference: 'test@0.0.1/main/component',
          pattern: '/__prefab__',
          children: args.children ?? [],
          ...(args.fields ? { fields: args.fields } : {}),
        }
        : {
          id: args.name,
          reference: args.root ?? 'test@0.0.1/main/component',
          pattern: args.pattern,
          ssr: true,
          children: args.children ?? [],
          ...(args.meta ? { meta: args.meta } : {}),
        };
      const entry = {
        name: args.name,
        scopeId: args.scopeId ?? 'common',
        target,
        live: null,
        liveDoc: null,
        locked: false,
        drafts: new Map([[draftId, { seq: 1, doc }]]),
      };
      store[kind].set(args.name, entry);
      return mcpJsonResponse(id, {
        name: args.name,
        scopeId: entry.scopeId,
        target,
        draftId,
        seq: 1,
      });
    }

    if (toolName === 'create_draft') {
      const kind = args.kind ?? 'pages';
      const item = store[kind].get(args.name);
      const draftId = `draft-${String(nextDraftNum++).padStart(6, '0')}`;
      item.drafts.set(draftId, { seq: 1, doc: structuredClone(item.liveDoc) });
      return mcpJsonResponse(id, {
        name: item.name,
        target: item.target,
        draftId,
      });
    }

    if (toolName === 'save_draft') {
      const kind = args.kind ?? 'pages';
      const item = store[kind].get(args.name);
      const draft = item.drafts.get(args.draftId);
      expect(args.seq).toBe(draft.seq);
      draft.doc = structuredClone(args.page);
      draft.seq += 1;
      return mcpJsonResponse(id, {
        name: item.name,
        target: item.target,
        draftId: args.draftId,
        seq: draft.seq,
      });
    }

    if (toolName === 'publish_page') {
      const kind = args.kind ?? 'pages';
      const item = store[kind].get(args.name);
      const draft = item.drafts.get(args.draftId);
      item.live = (item.live ?? 0) + 1;
      item.liveDoc = structuredClone(draft.doc);
      item.drafts.delete(args.draftId);
      return mcpJsonResponse(id, {
        name: item.name,
        target: item.target,
        live: item.live,
      });
    }

    throw new Error(`Unexpected MCP tool call: ${toolName}`);
  };

  return { fetchImpl, calls, store };
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('developer onboarding CLI E2E (Stage 1 & Stage 2)', () => {
  it('scaffolds, builds in memory, and renders all 3 initProject templates (starter, blank, blog)', async () => {
    const baseDir = makeTempDir('mosetta-onboarding-init-');

    // 1. starter template: Hero SSR + SQLite Counter server action
    {
      const dir = path.join(baseDir, 'starter-app');
      const initResult = await initProject({
        dir,
        template: 'starter',
        name: 'starter-demo',
        yes: true,
        quiet: true,
      });
      expect(initResult.template).toBe('starter');
      expect(initResult.name).toBe('starter-demo');

      const files = readTreeToMap(dir);
      const built = await buildInMemory(files, { brand: 'starter-demo', version: '0.0.1' });
      const runtime = await createMemoryDevRuntime({
        files: built.fs.files,
        content: contentMapFromFiles(files, 'starter-demo'),
        limits: { maxCpuMs: 5_000 },
      });
      try {
        const pageRes = await runtime.fetch('/');
        expect(pageRes.status).toBe(200);
        const html = await pageRes.text();
        expect(html).toContain('Welcome to starter-demo');
        expect(html).toContain('Clicks');
        expect(html).toContain('"ssrRendered":true');

        const counterSrv = 'starter-demo@0.0.1/counter/server';
        const read1 = await runtime.fetch(`/api/server-action/${counterSrv}/read`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'home' }),
        });
        expect(read1.status).toBe(200);
        expect(await read1.json()).toEqual({ key: 'home', count: 0 });

        const bump = await runtime.fetch(`/api/server-action/${counterSrv}/bump`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'home', step: 3 }),
        });
        expect(bump.status).toBe(200);
        expect(await bump.json()).toEqual({ key: 'home', count: 3 });

        const read2 = await runtime.fetch(`/api/server-action/${counterSrv}/read`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'home' }),
        });
        expect(read2.status).toBe(200);
        expect(await read2.json()).toEqual({ key: 'home', count: 3 });
      } finally {
        await runtime.close();
      }
    }

    // 2. blank template: minimal welcome SSR
    {
      const dir = path.join(baseDir, 'blank-app');
      const initResult = await initProject({
        dir,
        template: 'blank',
        name: 'blank-demo',
        yes: true,
        quiet: true,
      });
      expect(initResult.template).toBe('blank');

      const files = readTreeToMap(dir);
      const built = await buildInMemory(files, { brand: 'blank-demo', version: '0.0.1' });
      const runtime = await createMemoryDevRuntime({
        files: built.fs.files,
        content: contentMapFromFiles(files, 'blank-demo'),
        limits: { maxCpuMs: 5_000 },
      });
      try {
        const pageRes = await runtime.fetch('/');
        expect(pageRes.status).toBe(200);
        const html = await pageRes.text();
        expect(html).toContain('blank-demo');
        expect(html).toContain('docs.mosetta.dev');
        expect(html).toContain('"ssrRendered":true');
      } finally {
        await runtime.close();
      }
    }

    // 3. blog template: Post Header + SQLite Post List on / and /post/{slug}
    {
      const dir = path.join(baseDir, 'blog-app');
      const initResult = await initProject({
        dir,
        template: 'blog',
        name: 'blog-demo',
        yes: true,
        quiet: true,
      });
      expect(initResult.template).toBe('blog');

      const files = readTreeToMap(dir);
      const built = await buildInMemory(files, { brand: 'blog-demo', version: '0.0.1' });
      const runtime = await createMemoryDevRuntime({
        files: built.fs.files,
        content: contentMapFromFiles(files, 'blog-demo'),
        limits: { maxCpuMs: 5_000 },
      });
      try {
        const indexRes = await runtime.fetch('/');
        expect(indexRes.status).toBe(200);
        const indexHtml = await indexRes.text();
        expect(indexHtml).toContain('blog-demo Blog');
        expect(indexHtml).toContain('data-mosetta-node="blog-posts"');
        expect(indexHtml).toContain('Hello, World');
        expect(indexHtml).toContain('"ssrRendered":true');

        const detailRes = await runtime.fetch('/post/hello-world');
        expect(detailRes.status).toBe(200);
        const detailHtml = await detailRes.text();
        expect(detailHtml).toContain('/post/hello-world');
        expect(detailHtml).toContain('blog-demo Blog');
        expect(detailHtml).toContain('Hello, World');
        expect(detailHtml).toContain('"ssrRendered":true');

        const postListSrv = 'blog-demo@0.0.1/postList/server';
        const listRes = await runtime.fetch(`/api/server-action/${postListSrv}/list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ limit: 10 }),
        });
        expect(listRes.status).toBe(200);
        const listed = await listRes.json();
        expect(listed.posts).toHaveLength(1);
        expect(listed.posts[0]).toMatchObject({ slug: 'hello-world', title: 'Hello, World' });

        const slugRes = await runtime.fetch(`/api/server-action/${postListSrv}/list`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ limit: 1, slug: 'hello-world' }),
        });
        expect(slugRes.status).toBe(200);
        const bySlug = await slugRes.json();
        expect(bySlug.posts).toHaveLength(1);
        expect(bySlug.posts[0]).toMatchObject({ slug: 'hello-world', title: 'Hello, World' });
      } finally {
        await runtime.close();
      }
    }
  }, COLD_BUILD_TIMEOUT * 2);

  it('adds a full-stack tile, refuses duplicates with ALREADY_EXISTS, and ejects an editable workbench', async () => {
    const dir = makeTempDir('mosetta-onboarding-add-');
    await initProject({
      dir,
      template: 'blank',
      name: 'tile-demo',
      yes: true,
      quiet: true,
    });

    const added = await addTile(dir, {
      name: 'pricingCard',
      server: true,
      quiet: true,
    });
    expect(added.name).toBe('pricingCard');
    expect(added.created).toEqual(expect.arrayContaining([
      'tiles/pricingCard/pricingCard.settings.ts',
      'tiles/pricingCard/pricingCardCommon.ts',
      'tiles/pricingCard/pricingCard.server.ts',
      'tiles/pricingCard/pricingCard.component.tsx',
      'tiles/pricingCard/pricingCard.styles.css',
      'tests/pricingCard.test.ts',
    ]));
    expect(fs.readFileSync(path.join(dir, 'tests/pricingCard.test.ts'), 'utf8')).toContain("from '@mosetta/testing'");

    // Duplicate tile must fail atomically with code ALREADY_EXISTS
    await expect(
      addTile(dir, { name: 'pricingCard', server: true, quiet: true }),
    ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

    // Verify the added full-stack tile builds and runs its SQLite server action
    const files = readTreeToMap(dir);
    const built = await buildInMemory(files, { brand: 'tile-demo', version: '0.0.1' });
    const runtime = await createMemoryDevRuntime({
      files: built.fs.files,
      content: contentMapFromFiles(files, 'tile-demo'),
      limits: { maxCpuMs: 5_000 },
    });
    try {
      const actionRes = await runtime.fetch('/api/server-action/tile-demo@0.0.1/pricingCard/server/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'pro', delta: 5 }),
      });
      expect(actionRes.status).toBe(200);
      expect(await actionRes.json()).toEqual({ key: 'pro', total: 5 });
    } finally {
      await runtime.close();
    }

    // Eject workbench with locked: false
    const ejected = await ejectWorkbench(dir, { quiet: true });
    expect(ejected.locked).toBe(false);
    expect(ejected.created).toEqual([
      'pages/workbench/page.json',
      'pages/workbench/versions/1.json',
    ]);

    const wbMeta = JSON.parse(fs.readFileSync(path.join(dir, 'pages/workbench/page.json'), 'utf8'));
    const wbDoc = JSON.parse(fs.readFileSync(path.join(dir, 'pages/workbench/versions/1.json'), 'utf8'));
    expect(wbMeta).toMatchObject({ scopeId: 'common', locked: false, live: 1 });
    expect(wbDoc).toMatchObject({ id: 'workbench', pattern: '/workbench/{...rest}' });
  }, COLD_BUILD_TIMEOUT);

  it('prints next steps that stand on their own, and writes the starter test only where @mosetta/testing is', async () => {
    const baseDir = makeTempDir('mosetta-onboarding-steps-');

    // init: the non-blocking steps come first and every line enters the project folder itself,
    // so no command depends on a `cd` surviving from the previous one
    const dir = path.join(baseDir, 'nested-app');
    const initLines = [];
    await initProject({ dir, template: 'starter', yes: true, log: (line) => initLines.push(line) });
    const initOut = initLines.join('\n');
    expect(initOut).toContain(`cd "${dir}" && pnpm install`);
    expect(initOut).not.toMatch(/^\s+(?:pnpm|npx)/m);
    const at = ['pnpm install', 'pnpm test', 'npx mosetta build', 'npx mosetta add tile pricingCard --server', 'npx mosetta dev --open']
      .map((step) => initOut.indexOf(step));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(initOut).toContain('blocks until Ctrl+C');

    // init into the current folder needs no `cd` at all
    const inPlace = makeTempDir('mosetta-onboarding-in-place-');
    const inPlaceLines = [];
    await initProject({ cwd: inPlace, dir: '.', template: 'blank', yes: true, log: (line) => inPlaceLines.push(line) });
    const inPlaceOut = inPlaceLines.join('\n');
    expect(inPlaceOut).not.toContain('cd ');
    expect(inPlaceOut).toMatch(/Next steps \(you are already in the project folder\):\n {2}pnpm install/);

    // a new tile: the page it goes on, where `z` comes from, the test that is already there
    const lines = [];
    const added = await addTile(dir, { name: 'sampleCard', server: true, log: (line) => lines.push(line) });
    expect(added.created).toContain('tests/sampleCard.test.ts');
    const out = lines.join('\n');
    expect(out).toContain('pages/home/page.json');
    expect(out).toContain('pages/home/versions/1.json');
    expect(out).toContain('"id":"sample-card-1","reference":"nested-app@0.0.1/sampleCard","children":[]');
    expect(out).toContain("import { z } from '@mosetta/settings'");
    expect(out).toContain('pnpm test  # runs tests/sampleCard.test.ts');
    expect(out.match(/^\s+\d\. /gm)).toHaveLength(3);

    // without the testing kit in package.json the tile comes without a test, and says so
    const bareDir = makeTempDir('mosetta-onboarding-no-testing-');
    fs.writeFileSync(path.join(bareDir, 'package.json'), JSON.stringify({ name: 'bare-app', version: '0.0.1', exports: {} }));
    const bareLines = [];
    const bare = await addTile(bareDir, { name: 'solo', server: true, log: (line) => bareLines.push(line) });
    expect(bare.created.some((file) => file.startsWith('tests/'))).toBe(false);
    expect(bareLines.join('\n')).toContain('@mosetta/testing is not in package.json');
    expect(bareLines.join('\n')).toContain('Reference it from a page or a prefab as "bare-app@0.0.1/solo"');

    // and --no-test keeps it out where the kit is there
    const kept = await addTile(dir, { name: 'quietTile', test: false, log: () => {} });
    expect(kept.created.some((file) => file.startsWith('tests/'))).toBe(false);
  });

  it('names the file a block.settings mismatch is fixed in: the token file, or the action file the other way round', async () => {
    const dir = makeTempDir('mosetta-onboarding-parity-');
    await initProject({ dir, template: 'blank', name: 'parity-demo', yes: true, quiet: true });
    await addTile(dir, { name: 'feedback', server: true, quiet: true });
    const serverFile = path.join(dir, 'tiles/feedback/feedback.server.ts');
    const commonFile = path.join(dir, 'tiles/feedback/feedbackCommon.ts');
    const server = fs.readFileSync(serverFile, 'utf8');
    const common = fs.readFileSync(commonFile, 'utf8');
    // the in-RAM workspace resolves no `@mosetta/settings`: the schema is not what is under test
    const sources = () => {
      const files = readTreeToMap(dir);
      files.delete('tiles/feedback/feedback.settings.ts');
      return files;
    };
    const build = () => buildInMemory(sources(), { brand: 'parity-demo', version: '0.0.1', evaluate: evaluateModule });

    // the action declares the capability, its token does not carry blockContext
    fs.writeFileSync(serverFile, server.replace(
      "@DiServerAction(feedbackActionToken, { description: 'Feedback tile', capabilities: ['database.write'] })",
      "@DiServerAction(feedbackActionToken, { description: 'Feedback tile', capabilities: ['database.write', 'block.settings'] })",
    ));
    await expect(build())
      .rejects.toThrow(/action "run" declares 'block\.settings' on @DiServerAction, so its token must set blockContext: true — token file: tiles\/feedback\/feedbackCommon\.ts/);

    // the token carries blockContext, its action does not declare the capability
    fs.writeFileSync(serverFile, server);
    fs.writeFileSync(commonFile, common.replace("actionName: 'run',", "actionName: 'run',\n  blockContext: true,"));
    await expect(build())
      .rejects.toThrow(/sets blockContext: true on its token.*— action file: tiles\/feedback\/feedback\.server\.ts/);

    // both sides agree again: the build stands
    fs.writeFileSync(serverFile, server.replace(
      "@DiServerAction(feedbackActionToken, { description: 'Feedback tile', capabilities: ['database.write'] })",
      "@DiServerAction(feedbackActionToken, { description: 'Feedback tile', capabilities: ['database.write', 'block.settings'] })",
    ));
    await expect(build()).resolves.toMatchObject({ brand: 'parity-demo' });
  }, COLD_BUILD_TIMEOUT * 2);

  it('defaults login to Mosetta Cloud, supports --cabinet override, and links publish.default via MCP list_sites', async () => {
    const dir = makeTempDir('mosetta-onboarding-login-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'acme-site',
      version: '0.0.1',
      mosetta: {},
    }, null, 2));

    // Strict mode (push/secret) still requires explicit config or --cabinet
    expect(() => publishTargetOf(dir, 'default')).toThrow(/no installation to sign in to/);

    // Smart login mode defaults to Mosetta Cloud
    expect(publishTargetOf(dir, 'default', { defaultToCloud: true })).toEqual({
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
    });

    // Self-hosted VPS override via --cabinet
    expect(publishTargetOf(dir, 'default', {
      cabinet: 'https://vps.acme.test',
      defaultToCloud: true,
    })).toEqual({
      cabinet: 'https://vps.acme.test',
    });

    // Post-login site discovery & linking (multi-site with promptSelect + SSE response support)
    const sseFetch = async (input, init) => {
      const req = new Request(input, init);
      const body = await req.json();
      expect(body.params.name).toBe('list_sites');
      return mcpJsonResponse(body.id, [
        { site: 'staging-site', address: 'https://staging-site.mosetta.site' },
        { site: 'acme-prod', address: 'https://acme-prod.mosetta.site' },
      ], { sse: true });
    };

    const linked = await linkPublishTarget({
      root: dir,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      token: 'test-token',
      fetchImpl: sseFetch,
      promptSelect: (sites) => sites.find((s) => s.site === 'acme-prod')?.site ?? null,
    });
    expect(linked).toEqual({
      linked: true,
      target: 'default',
      project: 'acme-prod',
      site: 'acme-prod',
      paletteId: expect.stringMatching(/^pal_[0-9a-f]{32}$/),
      entry: {
        cabinet: DEFAULT_CLOUD_CABINET,
        api: DEFAULT_CLOUD_API,
        project: 'acme-prod',
        target: 'palettes/acme-site',
        paletteId: linked.paletteId,
      },
    });

    const savedPublish = JSON.parse(fs.readFileSync(path.join(dir, '.mosetta', 'publish.json'), 'utf8'));
    expect(savedPublish.targets.default).toEqual({
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      project: 'acme-prod',
      target: 'palettes/acme-site',
      paletteId: linked.paletteId,
    });

    // Already linked: does not overwrite unless --site is explicitly provided
    const skippedLink = await linkPublishTarget({
      root: dir,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      token: 'test-token',
      fetchImpl: () => {
        throw new Error('should not query MCP when already linked');
      },
    });
    expect(skippedLink).toMatchObject({ linked: false, reason: 'already-linked' });
  });

  it('pushes and pulls pages & prefabs via MCP while respecting locked pages, overwrite, and publish flags', async () => {
    const pushDir = makeTempDir('mosetta-onboarding-push-');
    await initProject({
      dir: pushDir,
      template: 'starter',
      name: 'sync-demo',
      yes: true,
      quiet: true,
    });

    // Link targets.default in .mosetta/publish.json
    const publishPath = path.join(pushDir, '.mosetta', 'publish.json');
    fs.mkdirSync(path.dirname(publishPath), { recursive: true });
    fs.writeFileSync(publishPath, `${JSON.stringify({
      targets: {
        default: {
          cabinet: 'https://platform.mosetta.org',
          api: 'https://api.mosetta.org',
          project: 'sync-site',
        },
      },
    }, null, 2)}\n`);

    // Add a locked page (must be skipped)
    fs.mkdirSync(path.join(pushDir, 'pages/workbench/versions'), { recursive: true });
    fs.writeFileSync(path.join(pushDir, 'pages/workbench/page.json'), JSON.stringify({
      scopeId: 'common', accessVersion: 1, locked: true, live: 1, versions: { 1: 'published' },
    }));
    fs.writeFileSync(path.join(pushDir, 'pages/workbench/versions/1.json'), JSON.stringify({
      id: 'workbench', reference: '@mosetta/editor@0.0.1/page/component', pattern: '/workbench/{...rest}', children: [],
    }));

    // Add a draft-only page with live: null (must be skipped)
    fs.mkdirSync(path.join(pushDir, 'pages/draftOnly'), { recursive: true });
    fs.writeFileSync(path.join(pushDir, 'pages/draftOnly/page.json'), JSON.stringify({
      scopeId: 'common', accessVersion: 1, live: null, versions: {},
    }));

    // Add a prefab (must be created before pages)
    fs.mkdirSync(path.join(pushDir, 'prefabs/siteHeader/versions'), { recursive: true });
    fs.writeFileSync(path.join(pushDir, 'prefabs/siteHeader/prefab.json'), JSON.stringify({
      scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' },
    }));
    fs.writeFileSync(path.join(pushDir, 'prefabs/siteHeader/versions/1.json'), JSON.stringify({
      id: 'siteHeader',
      reference: 'sync-demo@0.0.1/main/component',
      pattern: '/__prefab__',
      children: [
        {
          id: 'header-hero',
          reference: 'sync-demo@0.0.1/hero/component',
          settings: { heading: 'Header' },
          children: [],
        },
      ],
    }));

    const mcp = createMockMcpServer();

    // 1. Initial push (draft only, no publish)
    const firstPush = await contentPush(pushDir, {
      token: 'test-token',
      fetchImpl: mcp.fetchImpl,
    });
    expect(firstPush.site).toBe('sync-site');
    expect(firstPush.created.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'prefabs/siteHeader',
      'pages/home',
    ]);
    expect(firstPush.updated).toEqual([]);
    expect(firstPush.published).toEqual([]);
    expect(firstPush.skipped).toEqual(expect.arrayContaining([
      { kind: 'pages', name: 'workbench', reason: 'locked' },
      { kind: 'pages', name: 'draftOnly', reason: 'no-live' },
    ]));

    // Verify prefab was created before page
    const createOrder = mcp.calls
      .filter((c) => c.name === 'create_prefab' || c.name === 'create_page')
      .map((c) => `${c.name}:${c.args.name}`);
    expect(createOrder).toEqual(['create_prefab:siteHeader', 'create_page:home']);

    // 2. Second push without --overwrite skips existing remote entities
    const callsBeforeSkip = mcp.calls.length;
    const secondPush = await contentPush(pushDir, {
      token: 'test-token',
      fetchImpl: mcp.fetchImpl,
    });
    expect(secondPush.created).toEqual([]);
    expect(secondPush.updated).toEqual([]);
    expect(secondPush.skipped).toEqual(expect.arrayContaining([
      { kind: 'prefabs', name: 'siteHeader', reason: 'exists' },
      { kind: 'pages', name: 'home', reason: 'exists' },
      { kind: 'pages', name: 'workbench', reason: 'locked' },
      { kind: 'pages', name: 'draftOnly', reason: 'no-live' },
    ]));
    // Only list_pages calls should have happened
    expect(mcp.calls.slice(callsBeforeSkip).every((c) => c.name === 'list_pages')).toBe(true);

    // 3. Third push with --overwrite and --publish updates & publishes both
    const thirdPush = await contentPush(pushDir, {
      overwrite: true,
      publish: true,
      token: 'test-token',
      fetchImpl: mcp.fetchImpl,
    });
    expect(thirdPush.created).toEqual([]);
    expect(thirdPush.updated.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'prefabs/siteHeader',
      'pages/home',
    ]);
    expect(thirdPush.published.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'prefabs/siteHeader',
      'pages/home',
    ]);
    expect(mcp.store.pages.get('home').live).toBe(1);
    expect(mcp.store.prefabs.get('siteHeader').live).toBe(1);

    // 4. Add a locked remote page and an extra remote page, then test contentPull
    mcp.store.pages.set('workbench', {
      name: 'workbench',
      scopeId: 'common',
      target: { resourceId: 'pages:workbench', incarnation: 'inc-1', accessVersion: 1 },
      live: 1,
      liveDoc: { id: 'workbench', pattern: '/workbench/{...rest}', children: [] },
      locked: true,
      drafts: new Map(),
    });
    mcp.store.pages.set('about', {
      name: 'about',
      scopeId: 'marketing',
      target: { resourceId: 'pages:about', incarnation: 'inc-1', accessVersion: 1 },
      live: 2,
      liveDoc: {
        id: 'about',
        reference: 'sync-demo@0.0.1/main/component',
        pattern: '/about',
        ssr: true,
        children: [],
      },
      locked: false,
      drafts: new Map(),
    });

    const pullDir = makeTempDir('mosetta-onboarding-pull-');
    fs.writeFileSync(path.join(pullDir, 'package.json'), JSON.stringify({
      name: 'sync-demo',
      version: '0.0.1',
      mosetta: {},
    }, null, 2));
    fs.mkdirSync(path.join(pullDir, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(pullDir, '.mosetta', 'publish.json'), JSON.stringify({
      targets: {
        default: {
          cabinet: 'https://platform.mosetta.org',
          api: 'https://api.mosetta.org',
          project: 'sync-site',
        },
      },
    }, null, 2));

    // Seed local pages/home so pull without --overwrite preserves it
    fs.mkdirSync(path.join(pullDir, 'pages/home/versions'), { recursive: true });
    fs.writeFileSync(path.join(pullDir, 'pages/home/page.json'), JSON.stringify({
      scopeId: 'common', accessVersion: 1, live: 1, versions: { 1: 'published' },
    }));
    fs.writeFileSync(path.join(pullDir, 'pages/home/versions/1.json'), JSON.stringify({
      id: 'home', pattern: '/local-custom', children: [],
    }));

    const firstPull = await contentPull(pullDir, {
      token: 'test-token',
      fetchImpl: mcp.fetchImpl,
    });
    expect(firstPull.site).toBe('sync-site');
    expect(firstPull.pulled.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'prefabs/siteHeader',
      'pages/about',
    ]);
    expect(firstPull.skipped).toEqual(expect.arrayContaining([
      { kind: 'pages', name: 'home', reason: 'exists' },
      { kind: 'pages', name: 'workbench', reason: 'locked' },
    ]));

    // Local home stayed untouched; about and siteHeader were written
    expect(JSON.parse(fs.readFileSync(path.join(pullDir, 'pages/home/versions/1.json'), 'utf8')).pattern).toBe('/local-custom');
    expect(JSON.parse(fs.readFileSync(path.join(pullDir, 'pages/about/page.json'), 'utf8'))).toEqual({
      scopeId: 'marketing',
      accessVersion: 1,
      live: 1,
      versions: { 1: 'published' },
    });
    expect(JSON.parse(fs.readFileSync(path.join(pullDir, 'pages/about/versions/1.json'), 'utf8'))).toMatchObject({
      id: 'about',
      pattern: '/about',
    });
    expect(JSON.parse(fs.readFileSync(path.join(pullDir, 'prefabs/siteHeader/prefab.json'), 'utf8'))).toMatchObject({
      scopeId: 'common',
      live: 1,
    });
    expect(fs.existsSync(path.join(pullDir, 'pages/workbench'))).toBe(false);

    // Pull with --overwrite replaces local pages/home with remote version
    const secondPull = await contentPull(pullDir, {
      overwrite: true,
      token: 'test-token',
      fetchImpl: mcp.fetchImpl,
    });
    expect(secondPull.pulled.map((e) => `${e.kind}/${e.name}`)).toEqual([
      'prefabs/siteHeader',
      'pages/home',
      'pages/about',
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(pullDir, 'pages/home/versions/1.json'), 'utf8')).pattern).toBe('/');
  });

  it('creates and lists sites via Cabinet server-action API and handles login zero-sites flow', async () => {
    const dir = makeTempDir('mosetta-onboarding-site-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'acme-blog',
      version: '0.0.1',
      mosetta: {},
    }, null, 2));

    expect(parseSiteArgs(['site', 'create', 'my-blog', '--cabinet', 'https://platform.mosetta.dev', '--target', 'stage', '--no-link'])).toEqual({
      sub: 'create',
      name: 'my-blog',
      cabinet: 'https://platform.mosetta.dev',
      api: undefined,
      target: 'stage',
      link: false,
    });
    expect(parseSiteArgs(['site', 'list', '--root', dir, '--api', 'https://api.mosetta.dev'])).toEqual({
      sub: 'list',
      name: null,
      cabinet: undefined,
      api: 'https://api.mosetta.dev',
      target: 'default',
      link: true,
    });

    const projectsModuleId = '@mosetta/cabinet@0.0.1/projects/server';
    const createdSites = [];
    const takenSubdomains = new Set(['taken-site']);

    const cabinetFetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');

      if (auth === 'Bearer expired-token') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      expect(auth).toBe('Bearer valid-token');

      if (url.pathname === '/api/server-action/' && req.method === 'GET') {
        return Response.json({
          modules: [
            { module: '@mosetta/cabinet@0.0.1/other/server', actions: ['ping'] },
            { module: projectsModuleId, actions: [{ name: 'myAccount' }, { name: 'createSite' }, { name: 'removeSite' }] },
          ],
        });
      }

      if (url.pathname === `/api/server-action/${encodeURIComponent(projectsModuleId)}/createSite` && req.method === 'POST') {
        expect(req.headers.get('origin')).toBe(DEFAULT_CLOUD_CABINET);
        const body = await req.json();
        expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/i);
        if (takenSubdomains.has(body.subdomain)) {
          return Response.json({
            ok: false,
            code: 'SUBDOMAIN_TAKEN',
            message: `Subdomain "${body.subdomain}" is already in use.`,
          });
        }
        takenSubdomains.add(body.subdomain);
        const record = {
          id: `site-${createdSites.length + 1}`,
          subdomain: body.subdomain,
          host: `${body.subdomain}.mosetta.site`,
          status: 'active',
        };
        createdSites.push(record);
        return Response.json({ ok: true, ...record });
      }

      if (url.pathname === `/api/server-action/${encodeURIComponent(projectsModuleId)}/myAccount` && req.method === 'POST') {
        expect(req.headers.get('origin')).toBe(DEFAULT_CLOUD_CABINET);
        return Response.json({
          ok: true,
          account: {
            id: 'acct-1',
            login: 'dev@acme.test',
            owned: createdSites.length,
            limit: 5,
            projects: createdSites,
          },
        });
      }

      return new Response('not found', { status: 404 });
    };

    // 1. Invalid subdomain fails validation before network
    await expect(siteCommand(dir, {
      sub: 'create',
      name: '-Invalid_Name',
      token: 'valid-token',
      fetchImpl: () => {
        throw new Error('must not hit network for invalid subdomain');
      },
    })).rejects.toThrow(/invalid site name/i);

    await expect(siteCommand(dir, {
      sub: 'create',
      name: 'a',
      token: 'valid-token',
      fetchImpl: () => {
        throw new Error('must not hit network for 1-char subdomain');
      },
    })).rejects.toThrow(/invalid site name/i);

    // 2. SUBDOMAIN_TAKEN error propagates code & message
    await expect(siteCommand(dir, {
      sub: 'create',
      name: 'taken-site',
      token: 'valid-token',
      fetchImpl: cabinetFetch,
    })).rejects.toMatchObject({
      code: 'SUBDOMAIN_TAKEN',
      message: expect.stringContaining('SUBDOMAIN_TAKEN'),
    });

    // 3. 401 surfaces clear re-login instruction
    await expect(siteCommand(dir, {
      sub: 'create',
      name: 'fresh-site',
      token: 'expired-token',
      fetchImpl: cabinetFetch,
    })).rejects.toThrow(/mosetta login/);

    // 4. Successful site create writes publish.default with target: 'palettes/<name>'
    const created = await siteCommand(dir, {
      sub: 'create',
      name: 'my-first-site',
      token: 'valid-token',
      fetchImpl: cabinetFetch,
    });
    expect(created).toMatchObject({
      sub: 'create',
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      target: 'default',
      site: {
        id: 'site-1',
        subdomain: 'my-first-site',
        namespace: 'my-first-site',
      },
      linked: {
        linked: true,
        target: 'default',
        site: 'my-first-site',
      },
    });

    const publishAfterCreate = JSON.parse(fs.readFileSync(path.join(dir, '.mosetta', 'publish.json'), 'utf8'));
    expect(publishAfterCreate.targets.default).toMatchObject({
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      project: 'my-first-site',
      target: 'palettes/my-first-site',
    });

    const createSummary = siteSummaryLines(created).join('\n');
    expect(createSummary).toContain('my-first-site');
    expect(createSummary).toContain('palettes/my-first-site');
    expect(createSummary).toContain('mosetta build && mosetta push --draft');

    // 5. site list queries myAccount and formats sites + quota
    const listed = await siteCommand(dir, {
      sub: 'list',
      token: 'valid-token',
      fetchImpl: cabinetFetch,
    });
    expect(listed).toMatchObject({
      sub: 'list',
      cabinet: DEFAULT_CLOUD_CABINET,
      account: {
        login: 'dev@acme.test',
        owned: 1,
        limit: 5,
      },
    });
    const listSummary = siteSummaryLines(listed).join('\n');
    expect(listSummary).toContain('1/5');
    expect(listSummary).toContain('my-first-site');

    // 6. linkPublishTarget zero-sites flow: non-interactive logs hint & returns no-sites
    const zeroDir = makeTempDir('mosetta-onboarding-zero-');
    fs.writeFileSync(path.join(zeroDir, 'package.json'), JSON.stringify({
      name: 'brand-site',
      version: '0.0.1',
      mosetta: {},
    }, null, 2));

    const combinedFetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.origin === DEFAULT_CLOUD_API && url.pathname === '/mcp') {
        const body = await req.json();
        expect(body.params.name).toBe('list_sites');
        return mcpJsonResponse(body.id, []);
      }
      return cabinetFetch(input, init);
    };

    const logs = [];
    const nonInteractive = await linkPublishTarget({
      root: zeroDir,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      token: 'valid-token',
      fetchImpl: combinedFetch,
      stdin: { isTTY: false },
      log: (line) => logs.push(line),
    });
    expect(nonInteractive).toEqual({ linked: false, reason: 'no-sites' });
    expect(logs.join('\n')).toContain('mosetta site create');

    // 7. linkPublishTarget zero-sites flow: interactive promptCreate creates site & links publish.default
    let seenDefaultName = null;
    const interactive = await linkPublishTarget({
      root: zeroDir,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      token: 'valid-token',
      fetchImpl: combinedFetch,
      promptCreate: async ({ defaultName }) => {
        seenDefaultName = defaultName;
        return defaultName;
      },
    });
    expect(seenDefaultName).toBe('brand-site');
    expect(interactive).toMatchObject({
      linked: true,
      target: 'default',
      project: 'brand-site',
      site: 'brand-site',
      entry: {
        cabinet: DEFAULT_CLOUD_CABINET,
        api: DEFAULT_CLOUD_API,
        project: 'brand-site',
        target: 'palettes/brand-site',
      },
      created: {
        subdomain: 'brand-site',
        namespace: 'brand-site',
      },
    });

    const zeroPublish = JSON.parse(fs.readFileSync(path.join(zeroDir, '.mosetta', 'publish.json'), 'utf8'));
    expect(zeroPublish.targets.default).toMatchObject({
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      project: 'brand-site',
      target: 'palettes/brand-site',
    });
  });
});
