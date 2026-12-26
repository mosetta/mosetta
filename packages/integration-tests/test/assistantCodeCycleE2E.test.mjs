// Deterministic end-to-end assistant code-cycle test on pure Node dev-runtime ($0 in CI, 0 flakes):
//   reserved namespace (docs) -> delegated assistant service token -> GET/POST /sources (2+ files, serialized)
//   -> check_code -> build_draft -> edit_draft (saving doc.previewOverride)
//   -> Playground preview (with override) & Canvas preview (doc.previewOverride only, no header)
//   -> release_code -> publish_page -> live SSR.
// Covered cross-service actions:
//   @action:editor.tools.write.edit @action:editor.tools.write.publish
//   @action:editor.tools.read.describe @action:editor.tools.read.blocks
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeTar } from '../../tar/src/tar.mjs';
import { createEsbuildEngine } from '../../cli/src/esbuildEngine.mjs';
import { buildSources } from '../../../apps/builder/sources.mjs';
import { createDevRuntime } from '../../dev-runtime/src/dev-runtime.ts';
import { IdentityError } from '../../identity/src/identity.ts';
import { McpCodeToolset } from '../../mcp/src/mcp.ts';
import { MemoryRegistry } from '../../tenancy/src/tenancy.ts';
import { apiPaletteProject } from '../../host-platform/src/platform/apiAuth.ts';
import { serveApi } from '../../host-platform/src/platform/apiHost.ts';
import { paletteMcpListing } from '../../host-platform/src/host/paletteMcp.ts';
import { projectCapabilityAdmissionOf } from '../../host-platform/src/host/projectCapabilityAdmission.ts';
import { PublisherServiceInvocation } from '../../services/src/publisherServiceInvocation.ts';
import { HostContextCodec, SITE_HEADER } from '../../server-action/src/core/core.ts';
import { PREVIEW_OVERRIDE_HEADER } from '../../server/src/previewOverride.ts';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { threeTierFiles } from './helpers/threeTierFixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.join(here, 'fixtures');
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const asText = (value) => (typeof value === 'string' ? value : decoder.decode(value));

const ROOT_COMPONENT_ID = '@fixture/base@0.0.1/page/component';
const ROOT_SSR_ID = '@fixture/base@0.0.1/page/ssr';
const DRAFT_ID = 'agent-gleb-v1';
const DRAFT_OVERRIDE = `docs:${DRAFT_ID}`;
const GLEB_BLOCK_ID = 'docs@0.0.1/gleb/component';

function makeDelegatedCaller(userId, projectId, permissions) {
  return {
    proof: {
      kind: 'delegated',
      personId: userId,
      sessionId: 's_cycle',
      tokenId: `tok_${userId}`,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      via: ['service:ins_assistant'],
    },
    person: { id: userId, via: 'github', login: userId },
    current: {
      kind: 'delegated',
      personId: userId,
      sessionId: 's_cycle',
      tokenId: `tok_${userId}`,
      projectId,
      scopeIds: ['common'],
      cacheable: true,
      expiresAtMs: Date.now() + 3600_000,
      may: permissions.map((permission) => ({ projectId, permission, scopeId: '*' })),
    },
  };
}

/** Single-step in-memory source store enforcing the SqlProjectIo invariant (max 1 concurrent write). */
function createSingleStepSourcesStore() {
  const objects = new Map();
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    objects,
    get maxInFlight() { return maxInFlight; },
    store: {
      get: async (key) => {
        const entry = objects.get(key);
        return entry ? new Response(entry.bytes, { status: 200, headers: { etag: entry.etag } }) : new Response(null, { status: 404 });
      },
      put: async (key, body) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const bytes = body instanceof Uint8Array
            ? new Uint8Array(body)
            : typeof body === 'string'
              ? encoder.encode(body)
              : new Uint8Array(await new Response(body).arrayBuffer());
          // Brief tick ensures any accidental Promise.all parallel puts overlap here.
          await new Promise((resolve) => setTimeout(resolve, 2));
          const etag = `"e-${objects.size + 1}"`;
          objects.set(key, { bytes, etag });
          return new Response(null, { status: 200, headers: { etag } });
        } finally {
          inFlight -= 1;
        }
      },
      finish: async () => undefined,
      abandon: async () => undefined,
    },
  };
}

/** Deterministic scripted mock LLM loop ($0, no external network) executing tool calls in order. */
async function runMockAssistantTurn(script, toolList) {
  const byName = new Map(toolList.map((tool) => [tool.name, tool]));
  const trace = [];
  for (const step of script) {
    const tool = byName.get(step.tool);
    if (!tool) throw new Error(`Mock LLM requested unknown tool ${step.tool}`);
    const args = typeof step.args === 'function' ? step.args(trace) : step.args;
    const result = await tool.call(args);
    trace.push({ tool: step.tool, args, result });
  }
  return trace;
}

function writeFilesUnder(baseDir, entries) {
  for (const [rel, data] of entries) {
    const abs = path.join(baseDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
}

function mergeBuiltPaletteIntoPublicDir(publicDir, builtFiles, pkg) {
  const publicEntries = builtFiles.filter(([name]) => name.startsWith('public/'));
  const existingIndexPath = path.join(publicDir, 'index.json');
  const existingIndex = fs.existsSync(existingIndexPath)
    ? JSON.parse(fs.readFileSync(existingIndexPath, 'utf8'))
    : { version: 1, palettes: {} };
  for (const [name, data] of publicEntries) {
    const rel = name.slice('public/'.length);
    if (rel === 'index.json') {
      const incoming = JSON.parse(asText(data));
      existingIndex.palettes = { ...existingIndex.palettes, ...incoming.palettes };
      fs.writeFileSync(existingIndexPath, JSON.stringify(existingIndex));
      continue;
    }
    if (rel === 'deps/index.json') {
      const depsPath = path.join(publicDir, 'deps/index.json');
      const prev = fs.existsSync(depsPath) ? JSON.parse(fs.readFileSync(depsPath, 'utf8')) : { version: 1, entries: {} };
      const incoming = JSON.parse(asText(data));
      fs.mkdirSync(path.dirname(depsPath), { recursive: true });
      fs.writeFileSync(depsPath, JSON.stringify({ version: 1, entries: { ...prev.entries, ...incoming.entries } }));
      continue;
    }
    const abs = path.join(publicDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
  expect(existingIndex.palettes[pkg]?.latest).toBe('0.0.1');
}

function writeDraftBuildIntoPublicDir(publicDir, builtFiles, pkg, draftId) {
  const draftRoot = path.join(publicDir, 'drafts', pkg, draftId);
  fs.mkdirSync(draftRoot, { recursive: true });
  const publicEntries = builtFiles.filter(([name]) => name.startsWith('public/'));
  let releaseManifest = null;
  for (const [name, data] of publicEntries) {
    const rel = name.slice('public/'.length);
    if (rel === 'index.json' || rel === 'deps/index.json') continue;
    if (rel === `${pkg}@0.0.1/manifest.json`) {
      releaseManifest = JSON.parse(asText(data));
      fs.writeFileSync(path.join(draftRoot, 'manifest.json'), JSON.stringify(releaseManifest));
      continue;
    }
    const abs = path.join(draftRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, data);
  }
  const poolPath = path.join(publicDir, 'drafts', 'pool.json');
  fs.mkdirSync(path.dirname(poolPath), { recursive: true });
  fs.writeFileSync(poolPath, JSON.stringify({
    drafts: [{
      id: draftId,
      channel: 'agent-gleb',
      revision: 1,
      version: '0.0.1',
      at: '2026-12-19T12:00:00Z',
      pkg,
      blocks: ['gleb'],
    }],
  }));
  return releaseManifest;
}

describe('PM-0104 deterministic assistant code-cycle E2E on dev-runtime', () => {
  let engine = null;
  let temporary = '';
  let runtime = null;
  let cookie = '';
  const origin = 'http://docs.mosetta.local';
  const readCred = { accessKeyId: 'SYNTHETICREAD', secretAccessKey: 'synthetic-read' };
  const writeCred = { accessKeyId: 'SYNTHETICWRITE', secretAccessKey: 'synthetic-write' };

  async function buildBaseRootFiles() {
    const compCode = 'export default { Component() { return "base-root"; } };\n';
    const placeholderCode = 'export default { Component() { return "docs-placeholder"; } };\n';
    const ssrCode = [
      'export default {',
      '  async fetch(request, env) {',
      '    const catalog = (await import("./" + env.CATALOG_MODULE)).default;',
      '    const placed = Object.fromEntries(catalog.map((e) => [e.id, e.provider ?? null]));',
      '    const glebEntry = catalog.find((e) => e.id === "docs@0.0.1/gleb/component");',
      '    let rendered = null;',
      '    if (glebEntry) {',
      '      const base = env.PROVIDERS.find((p) => p.key === (glebEntry.provider ?? null))?.publicBase ?? env.PROVIDERS[0]?.publicBase;',
      '      const assetUrl = base + "docs@0.0.1/gleb/gleb.component.js";',
      '      const res = await fetch(assetUrl);',
      '      rendered = res.ok ? await res.text() : ("HTTP_" + res.status);',
      '    }',
      '    return new Response(JSON.stringify({',
      '      overrides: env.OVERRIDES ?? null,',
      '      placed,',
      '      hasGleb: Boolean(glebEntry),',
      '      glebProvider: glebEntry?.provider ?? null,',
      '      renderedContainsDraft: typeof rendered === "string" && rendered.includes("Gleb from draft"),',
      '    }), { headers: { "content-type": "application/json" } });',
      '  },',
      '};',
    ].join('\n');

    const compBytes = encoder.encode(compCode);
    const compIntegrity = `sha256-${Buffer.from(await crypto.subtle.digest('SHA-256', compBytes)).toString('base64')}`;
    const placeholderBytes = encoder.encode(placeholderCode);
    const placeholderIntegrity = `sha256-${Buffer.from(await crypto.subtle.digest('SHA-256', placeholderBytes)).toString('base64')}`;
    const ssrBytes = encoder.encode(ssrCode);
    const ssrIntegrity = `sha256-${Buffer.from(await crypto.subtle.digest('SHA-256', ssrBytes)).toString('base64')}`;

    const basePublic = threeTierFiles([
      {
        id: ROOT_COMPONENT_ID,
        reference: { namespace: '@fixture/base', name: 'page', version: '0.0.1', type: 'component' },
        isRoot: true,
        dependencies: [],
        integrity: compIntegrity,
      },
    ]);
    const basePrivate = threeTierFiles([
      {
        id: ROOT_SSR_ID,
        reference: { namespace: '@fixture/base', name: 'page', version: '0.0.1', type: 'ssr' },
        dependencies: [],
        integrity: ssrIntegrity,
      },
    ]);
    const docsPublic = threeTierFiles([
      {
        id: 'docs@0.0.0/placeholder/component',
        reference: { namespace: 'docs', name: 'placeholder', version: '0.0.0', type: 'component' },
        dependencies: [],
        integrity: placeholderIntegrity,
      },
    ]);
    const docsPrivate = threeTierFiles([], { includeDeps: false });
    return {
      publicFiles: [
        ...basePublic,
        ['@fixture/base@0.0.1/page/page.component.js', compBytes],
      ],
      privateFiles: [
        ...basePrivate,
        ['@fixture/base@0.0.1/page/page.ssr.mjs', ssrBytes],
      ],
      docsPublicFiles: [
        ...docsPublic,
        ['docs@0.0.0/placeholder/placeholder.component.js', placeholderBytes],
      ],
      docsPrivateFiles: [...docsPrivate],
    };
  }

  async function setupReservedRegistry() {
    const registry = new MemoryRegistry({
      people: [
        { id: 'u_op', via: 'github', login: 'operator', email: 'op@example.test' },
        { id: 'u_docs', via: 'github', login: 'docs-owner', email: 'docs@example.test' },
        { id: 'u_editor', via: 'github', login: 'docs-editor', email: 'editor@example.test' },
        { id: 'u_foreign', via: 'github', login: 'acme-owner', email: 'acme@example.test' },
      ],
    });
    const cabinet = await registry.create({
      subdomain: 'cab-site', namespace: 'cabinet',
      owner: { id: 'u_op', via: 'github', login: 'operator' }, status: 'active', newcomerLimit: 5,
    });
    const docs = await registry.create({
      subdomain: 'docs-site', namespace: 'docs',
      owner: { id: 'u_docs', via: 'github', login: 'docs-owner' }, status: 'active', newcomerLimit: 5,
    });
    const acme = await registry.create({
      subdomain: 'acme', namespace: 'acme',
      owner: { id: 'u_foreign', via: 'github', login: 'acme-owner' }, status: 'active', newcomerLimit: 5,
    });
    if (!cabinet.ok || !docs.ok || !acme.ok) throw new Error('Failed to create test projects');
    const ensured = await registry.ensurePalette(docs.project.id, '@mosetta/docs', undefined, { allowPlatformReserved: true });
    if (!ensured.ok) throw new Error('Failed to register @mosetta/docs');
    return { registry, cabinet: cabinet.project, docs: docs.project, acme: acme.project };
  }

  beforeAll(async () => {
    engine = await createEsbuildEngine();
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-assistant-code-cycle-'));
    for (const dir of ['pages', 'prefabs', 'media', '.mosetta', 'static/current/public', 'static/current/private']) {
      fs.mkdirSync(path.join(temporary, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(temporary, 'config.json'), JSON.stringify({ namespace: 'docs' }));
    const base = await buildBaseRootFiles();
    writeFilesUnder(path.join(temporary, 'static/current/public'), base.publicFiles);
    writeFilesUnder(path.join(temporary, 'static/current/private'), base.privateFiles);
    writeFilesUnder(path.join(temporary, 'static/current/public/docs-code'), base.docsPublicFiles);
    writeFilesUnder(path.join(temporary, 'static/current/private/docs-code'), base.docsPrivateFiles);

    const providers = [
      { name: 'dev-read', store: 'content', intent: 'read', connector: { transport: 's3', endpoint: `${origin}/__mosetta_s3__/`, bucket: 'content', credentials: readCred } },
      { name: 'dev-write', store: 'content', intent: 'read-write', connector: { transport: 's3', endpoint: `${origin}/__mosetta_s3__/`, bucket: 'content', credentials: writeCred } },
      { name: 'dev-pub', store: 'public-code', intent: 'read', connector: { transport: 'web', url: `${origin}/` } },
      { name: 'dev-priv', store: 'private-code', intent: 'read', connector: { transport: 'web', url: `${origin}/private/` } },
      { name: 'docs-pub', store: 'public-code', intent: 'read', source: 'docs', palettes: ['docs'], connector: { transport: 'web', url: `${origin}/docs-code/` } },
      { name: 'docs-priv', store: 'private-code', intent: 'read', source: 'docs', palettes: ['docs'], connector: { transport: 'web', url: `${origin}/private/docs-code/` } },
    ];
    const bootstrap = 'c'.repeat(96);
    runtime = await createDevRuntime({
      origin,
      providerOrigin: `${origin}/`,
      staticDir: path.join(temporary, 'static'),
      appRoot: temporary,
      contentRoot: temporary,
      providersJson: JSON.stringify(providers),
      contentProfile: {
        root: 'd'.repeat(64),
        bootstrap,
        expiresAtMs: Date.now() + 60_000,
        stateDir: path.join(temporary, '.mosetta/content-profile/state'),
      },
      log: (line) => fs.appendFileSync(path.join(temporary, 'dev-runtime.log'), `${line}\n`),
    });
    const login = await runtime.fetch(`${origin}/__mosetta__/dev/session?key=${bootstrap}`, { redirect: 'manual' });
    expect(login.status).toBe(303);
    cookie = login.headers.get('set-cookie').split(';')[0];
  }, COLD_BUILD_TIMEOUT);

  afterAll(async () => {
    if (runtime) await runtime.close();
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  });

  async function contentCommand(action, input) {
    const res = await runtime.fetch(`${origin}/__mosetta__/content/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify({ action, input }),
    });
    const body = await res.json();
    expect(res.status, `${action}: ${JSON.stringify(body)}`).toBe(200);
    expect(body.ok, `${action}: ${JSON.stringify(body)}`).toBe(true);
    return body;
  }

  it('runs reserved namespace -> delegated assistant token -> GET/POST /sources (2+ files) -> check_code -> build_draft -> edit_draft (previewOverride) -> Playground & Canvas preview -> release_code -> live SSR', async () => {
    const { registry, cabinet, docs, acme } = await setupReservedRegistry();
    const sourcesStore = createSingleStepSourcesStore();

    const makeApiHostFor = (callerFor) => ({
      identity: {
        person: () => Promise.resolve({ id: 'u_docs', via: 'github', login: 'docs-owner' }),
        caller: callerFor,
        forward: () => Promise.reject(new Error('unexpected forward')),
        bindInvocation: () => Promise.reject(new Error('unexpected bindInvocation')),
        sites: () => Promise.resolve([]),
      },
      registry,
      cabinetProjectId: cabinet.id,
      operatorPermission: '@mosetta/platform.operate',
      targets: new Map(),
      fullIdOf: () => Promise.resolve('@mosetta/api@0.0.1/code/server'),
      run: () => Promise.resolve(Response.json({ ok: true })),
      paletteTarget: async (brand, projectHint) => {
        const project = await apiPaletteProject(registry, brand, projectHint);
        if (!project) return null;
        return { name: `palettes/${brand}`, palette: brand, ...(projectHint ? { project: projectHint } : {}), providers: [], requireClean: false };
      },
      sourcesOf: () => Promise.resolve(sourcesStore.store),
      templateOf: (brand) => Promise.resolve({
        'package.json': JSON.stringify({ name: brand, version: '0.0.1', private: true, exports: { './*': './tiles/*/*.component.tsx' }, mosetta: {} }),
        'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', jsx: 'react-jsx' } }),
      }),
    });

    // 1. Verify delegated service admission & reserved namespace authorization boundaries.
    const apiOrigin = 'https://api.mosetta.local';
    const consumerOrigin = 'https://docs.mosetta.local';
    const publisherOrigin = 'https://assistant.mosetta.local';
    const grants = ['@mosetta/editor/content', '@mosetta/forge', '@code'];
    const plan = {
      consumerOrigin,
      consumerProjectId: docs.id,
      publisherOrigin,
      brand: '@mosetta/assistant',
      version: '0.0.38',
      installation: 'ins_assistant',
      grant: grants,
      block: null,
    };
    const activeConnection = {
      brand: plan.brand,
      publisher: publisherOrigin,
      installation: plan.installation,
      key: 'msi_technical',
      version: plan.version,
      grant: grants,
      at: '2026-12-19T12:00:00Z',
      by: 'docs-owner',
    };
    const activeInstallation = {
      id: plan.installation,
      keyHash: 'hash_assistant',
      consumer: consumerOrigin,
      brand: plan.brand,
      version: plan.version,
      grant: grants,
      person: { id: 'u_docs', via: 'github', login: 'docs-owner' },
      status: 'active',
      createdAt: '2026-12-19T12:00:00Z',
    };
    const admitFor = async (caller) => {
      const invocation = new PublisherServiceInvocation(plan, {
        installations: {
          byId: async () => activeInstallation,
          list: async () => [activeInstallation],
          create: async () => { throw new Error('unexpected create'); },
          setStatus: async () => undefined,
        },
        connection: async () => activeConnection,
        caller: async () => caller,
        callback: async () => ({
          fetch: (request) => {
            const url = new URL(request.url);
            if (url.origin === apiOrigin) {
              return serveApi(request, makeApiHostFor(async (pid) => (pid === docs.id ? caller : Promise.reject(new IdentityError('FORBIDDEN')))));
            }
            return runtime.fetch(request);
          },
        }),
        code: async () => ({ api: apiOrigin, palette: docs.namespace, projectId: docs.id }),
      });
      let captured = null;
      const target = { moduleId: '@mosetta/assistant@0.0.38/assistant/server', source: { store: 'private-code', path: 'assistant.server.js' }, endpoint: null };
      const response = await invocation.admit(
        new Request(`${publisherOrigin}/api/server-action/@mosetta/assistant@0.0.38/assistant/server/turn`, { method: 'POST', body: '{}' }),
        async (request, override) => {
          const executed = await override(request, target);
          if (executed instanceof Response) return executed;
          captured = executed;
          return Response.json({ ok: true });
        },
      );
      expect(response.status).toBe(200);
      return {
        site: HostContextCodec.parseSite(captured.request.headers.get(SITE_HEADER)),
        outbound: captured.callerOutbound,
      };
    };

    const docsOwnerCaller = makeDelegatedCaller('u_docs', docs.id, ['code.edit', 'code.release', 'content.edit', 'content.publish']);
    const docsEditorCaller = makeDelegatedCaller('u_editor', docs.id, ['content.edit']);
    const foreignCaller = makeDelegatedCaller('u_foreign', acme.id, ['code.edit', 'code.release']);

    // Editor without code.edit/code.release must NOT see site.code and gets 403 on code callbacks.
    const editorAdmitted = await admitFor(docsEditorCaller);
    expect(editorAdmitted.site.code).toBeUndefined();
    const editorSourcesRes = await serveApi(
      new Request(`${apiOrigin}/v1/palettes/docs/sources`),
      makeApiHostFor(async (pid) => (pid === docs.id ? docsEditorCaller : Promise.reject(new IdentityError('FORBIDDEN')))),
    );
    expect(editorSourcesRes.status).toBe(403);

    // Foreign tenant must get 403 on reserved own-namespace palette `docs`.
    const foreignSourcesRes = await serveApi(
      new Request(`${apiOrigin}/v1/palettes/docs/sources`),
      makeApiHostFor(async (pid) => (pid === acme.id ? foreignCaller : Promise.reject(new IdentityError('FORBIDDEN')))),
    );
    expect(foreignSourcesRes.status).toBe(403);

    // Owner on reserved namespace `docs` receives delegated site.code without cabinet operator rights.
    const ownerAdmitted = await admitFor(docsOwnerCaller);
    expect(ownerAdmitted.site.code).toEqual({ api: apiOrigin, palette: 'docs' });

    // Real McpCodeToolset wired through PublisherServiceInvocation's callerOutbound -> serveApi!
    const delegatedCodeFetch = async (request) => {
      const url = new URL(request.url);
      return ownerAdmitted.outbound.fetch(new Request(`${apiOrigin}${url.pathname}${url.search}`, {
        method: request.method,
        headers: request.headers,
        body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text(),
      }));
    };
    const codeToolset = new McpCodeToolset({
      projectsDomain: 'mosetta.local',
      sitesOf: async () => [{ project: { subdomain: 'docs', namespace: 'docs' } }],
      api: delegatedCodeFetch,
      site: (req) => runtime.fetch(req),
      registry: 'https://registry.npmjs.org',
    }, docsOwnerCaller.person).tools();

    // Seed initial published `home` page on dev-runtime and open a draft `d1`.
    const basePage = {
      id: 'home',
      reference: ROOT_COMPONENT_ID,
      pattern: '/',
      meta: { title: 'Docs Home' },
      children: [],
    };
    const createdHome = await contentCommand('create', { kind: 'pages', name: 'home', scopeId: 'common', document: basePage });
    await contentCommand('publish', { target: createdHome.target, draftId: createdHome.draftId });
    const draftFork = await contentCommand('fork', { target: createdHome.target, source: { revision: 1 } });
    const plainDraftFork = await contentCommand('fork', { target: createdHome.target, source: { revision: 1 } });

    const fine = () => Promise.resolve({ ok: true, output: '' });
    let lastBuiltFiles = null;
    const readCurrentSourcesTar = async (checkOnly = false) => {
      const res = await delegatedCodeFetch(new Request('https://api.mosetta.local/v1/palettes/docs/sources'));
      expect(res.status).toBe(200);
      const { files } = await res.json();
      const entries = Object.entries(files).map(([name, data]) => ({ name: `sources/${name}`, data: encoder.encode(data) }));
      if (checkOnly) {
        entries.push({ name: 'options.json', data: encoder.encode(JSON.stringify({ mode: 'production', check: true })) });
      }
      return writeTar(entries);
    };

    const forgeAndContentTools = [
      ...codeToolset,
      {
        name: 'check_code',
        description: 'check',
        inputSchema: { type: 'object' },
        call: async () => {
          const tar = await readCurrentSourcesTar(true);
          return buildSources(tar, { engine, install: fine, typecheck: fine, workdir: fixtures });
        },
      },
      {
        name: 'build_draft',
        description: 'build draft',
        inputSchema: { type: 'object' },
        call: async () => {
          const tar = await readCurrentSourcesTar(false);
          const built = await buildSources(tar, { engine, install: fine, typecheck: fine, workdir: fixtures });
          expect(built.ok, built.output).toBe(true);
          lastBuiltFiles = built.files;
          const manifest = writeDraftBuildIntoPublicDir(path.join(temporary, 'static/current/public/docs-code'), built.files, 'docs', DRAFT_ID);
          expect(manifest.entities.some((e) => e.id === GLEB_BLOCK_ID)).toBe(true);
          return { ok: true, draft: DRAFT_ID, override: DRAFT_OVERRIDE, version: '0.0.1', blocks: ['gleb'] };
        },
      },
      {
        name: 'edit_draft',
        description: 'edit draft',
        inputSchema: { type: 'object', properties: { previewOverride: { type: 'string' } } },
        call: async ({ draftId, previewOverride }) => {
          const currentPath = path.join(temporary, 'pages/home/drafts', `${draftId}.json`);
          const current = JSON.parse(fs.readFileSync(currentPath, 'utf8'));
          const nextSeq = (current.seq ?? 1) + 1;
          const nextDoc = {
            ...basePage,
            seq: nextSeq,
            ...(previewOverride ? { previewOverride } : {}),
            children: [{ id: 'gleb-1', reference: GLEB_BLOCK_ID, settings: {}, children: [] }],
          };
          await contentCommand('save', { target: createdHome.target, draftId, document: nextDoc });
          return { ok: true, name: 'home', draftId, seq: nextSeq, ...(previewOverride ? { previewOverride } : {}) };
        },
      },
      {
        name: 'release_code',
        description: 'release',
        inputSchema: { type: 'object' },
        call: async () => {
          expect(lastBuiltFiles, 'build_draft ran before release_code').toBeTruthy();
          mergeBuiltPaletteIntoPublicDir(path.join(temporary, 'static/current/public/docs-code'), lastBuiltFiles, 'docs');
          mergeBuiltPaletteIntoPublicDir(path.join(temporary, 'static/current/public'), lastBuiltFiles, 'docs');
          return { ok: true, version: '0.0.1', released: [GLEB_BLOCK_ID] };
        },
      },
      {
        name: 'publish_page',
        description: 'publish',
        inputSchema: { type: 'object' },
        call: async ({ draftId }) => contentCommand('publish', { target: createdHome.target, draftId }),
      },
    ];

    // 2. Run the deterministic scripted mock LLM turn through the full code cycle!
    const glebComponentTsx = [
      'export default {',
      '  Component() {',
      '    return "Gleb from draft";',
      '  },',
      '};',
      '',
    ].join('\n');
    const glebStylesCss = '.gleb-badge { display: inline-block; }\n';

    const trace = await runMockAssistantTurn([
      { tool: 'read_code', args: { site: 'docs' } },
      {
        tool: 'edit_code',
        args: (steps) => ({
          site: 'docs',
          base: steps[0].result.snapshot ?? null,
          write: {
            'package.json': JSON.stringify({
              name: 'docs',
              version: '0.0.1',
              private: true,
              exports: { './*': './tiles/*/*.component.tsx' },
              mosetta: {},
            }),
            'tiles/gleb/gleb.component.tsx': glebComponentTsx,
            'tiles/gleb/gleb.styles.css': glebStylesCss,
          },
        }),
      },
      { tool: 'check_code', args: {} },
      { tool: 'build_draft', args: {} },
      {
        tool: 'edit_draft',
        args: (steps) => ({
          draftId: draftFork.draftId,
          previewOverride: steps.find((s) => s.tool === 'build_draft').result.override,
        }),
      },
    ], forgeAndContentTools);

    // Multi-file POST /sources serialized strictly (never concurrent Project I/O steps).
    expect(sourcesStore.maxInFlight).toBe(1);
    expect(trace.find((s) => s.tool === 'check_code').result).toMatchObject({ ok: true });
    expect(trace.find((s) => s.tool === 'build_draft').result).toMatchObject({ ok: true, override: DRAFT_OVERRIDE });
    expect(trace.find((s) => s.tool === 'edit_draft').result).toMatchObject({ ok: true, previewOverride: DRAFT_OVERRIDE });

    // Save a contrast draft WITHOUT previewOverride (same block reference) to prove readDraftOverrides matters.
    await forgeAndContentTools.find((t) => t.name === 'edit_draft').call({ draftId: plainDraftFork.draftId, previewOverride: undefined });

    // 3. Verify Playground preview (with x-mosetta-preview-override header) resolves the draft block!
    const playgroundPreview = await runtime.fetch(`${origin}/?previewToken=home.${draftFork.draftId}`, {
      headers: { cookie, 'sec-fetch-site': 'same-origin', [PREVIEW_OVERRIDE_HEADER]: DRAFT_OVERRIDE },
    });
    const playgroundJson = await playgroundPreview.json();
    expect(playgroundPreview.status, JSON.stringify(playgroundJson)).toBe(200);
    expect(playgroundJson).toMatchObject({
      overrides: { 'docs/gleb': '0.0.1' },
      hasGleb: true,
      glebProvider: `docs/drafts/${DRAFT_ID}`,
    });
    const draftAsset = await runtime.fetch(`${origin}/docs-code/drafts/docs/${DRAFT_ID}/docs@0.0.1/gleb/gleb.component.js`);
    expect(draftAsset.status).toBe(200);
    expect(await draftAsset.text()).toContain('Gleb from draft');

    // 4. Verify Canvas "Open in the editor" (NO previewOverride header/query — relies purely on doc.previewOverride)!
    const savedDraftJson = JSON.parse(fs.readFileSync(path.join(temporary, 'pages/home/drafts', `${draftFork.draftId}.json`), 'utf8'));
    expect(savedDraftJson.previewOverride).toBe(DRAFT_OVERRIDE);
    const canvasPreview = await runtime.fetch(`${origin}/?previewToken=home.${draftFork.draftId}`, {
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
    });
    const canvasJson = await canvasPreview.json();
    expect(canvasPreview.status, JSON.stringify(canvasJson)).toBe(200);
    expect(canvasJson).toMatchObject({
      overrides: { 'docs/gleb': '0.0.1' },
      hasGleb: true,
      glebProvider: `docs/drafts/${DRAFT_ID}`,
    });

    // Contrast: draft without doc.previewOverride does NOT resolve the unreleased draft block in Canvas.
    const plainPreview = await runtime.fetch(`${origin}/?previewToken=home.${plainDraftFork.draftId}`, {
      headers: { cookie, 'sec-fetch-site': 'same-origin' },
    });
    const plainJson = await plainPreview.json();
    expect(plainPreview.status).toBe(200);
    expect(plainJson.hasGleb).toBe(false);

    // Safety check: publish_page before release_code (with unreleased draft block + previewOverride) must be rejected.
    const prematurePublish = await runtime.fetch(`${origin}/__mosetta__/content/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify({ action: 'publish', input: { target: createdHome.target, draftId: draftFork.draftId } }),
    });
    expect(await prematurePublish.json()).toMatchObject({ ok: false, code: 'PUBLISH_VALIDATION' });

    // 5. Complete the cycle: release_code -> clear previewOverride on draft -> publish_page -> live SSR!
    await runMockAssistantTurn([
      { tool: 'release_code', args: {} },
      { tool: 'edit_draft', args: { draftId: draftFork.draftId, previewOverride: null } },
      { tool: 'publish_page', args: { draftId: draftFork.draftId } },
    ], forgeAndContentTools);

    const liveRes = await runtime.fetch(`${origin}/`);
    const liveJson = await liveRes.json();
    expect(liveRes.status, JSON.stringify(liveJson)).toBe(200);
    expect(liveJson).toMatchObject({
      overrides: null,
      hasGleb: true,
    });
    const releasedAsset = await runtime.fetch(`${origin}/docs-code/docs@0.0.1/gleb/gleb.component.js`);
    expect(releasedAsset.status).toBe(200);
    expect(await releasedAsset.text()).toContain('Gleb from draft');
  }, 2 * COLD_BUILD_TIMEOUT);

  it('enforces external /mcp 4-role matrix (owner user∩palette, editor without code perms, cross-tenant non-member, anon) @action:editor.mcp.endpoint', async () => {
    const forge = '@mosetta/forge';
    const approvedForge = {
      source: 'host', palette: forge, version: '0.0.6',
      required: ['actions.invoke'], granted: ['actions.invoke'], revision: 1,
    };
    const modules = [
      {
        module: '@mosetta/editor@0.0.181/content/server',
        handlers: [],
        actions: [
          { name: 'listPages', tool: 'list_pages', description: 'List pages', input: { type: 'object' } },
          { name: 'describeBlock', tool: 'describe_block', description: 'Describe block', input: { type: 'object' } },
        ],
      },
      {
        module: `${forge}@0.0.6/sandbox/server`,
        handlers: [],
        actions: [
          { name: 'checkCode', capabilities: ['actions.invoke'], input: { type: 'object' }, mcp: { name: 'check_code', description: 'Check code', readOnly: true } },
          { name: 'buildDraft', capabilities: ['actions.invoke'], input: { type: 'object' }, mcp: { name: 'build_draft', description: 'Build draft', readOnly: false } },
          { name: 'releaseCode', capabilities: ['actions.invoke'], input: { type: 'object' }, mcp: { name: 'release_code', description: 'Release code', readOnly: false } },
        ],
      },
    ];
    const queryTools = async (projectCaps, caller) => {
      const snapshot = { id: 'proj-docs', status: 'active', ready: true, paletteCapabilities: projectCaps };
      const res = await paletteMcpListing({
        projectId: 'proj-docs',
        providers: [],
        siteCode: { api: 'https://api.mosetta.local', palette: 'docs' },
        paletteService: {},
        identity: { caller: async () => caller },
        actionCapabilityAdmission: projectCapabilityAdmissionOf(async () => snapshot),
      }, Response.json({ modules }));
      const json = await res.json();
      return json.modules.flatMap((mod) => mod.actions.map((action) => action.tool));
    };

    const ownerCaller = {
      person: { id: 'u_owner' },
      current: { projectId: 'proj-docs', may: [{ projectId: 'proj-docs', permission: '*', scopeId: '*' }], scopeIds: ['common'] },
    };
    const editorCaller = {
      person: { id: 'u_editor' },
      current: {
        projectId: 'proj-docs',
        may: [
          { projectId: 'proj-docs', permission: 'content.read', scopeId: 'common' },
          { projectId: 'proj-docs', permission: 'content.edit', scopeId: 'common' },
        ],
        scopeIds: ['common'],
      },
    };
    const crossTenantCaller = {
      person: { id: 'u_other' },
      current: { projectId: 'proj-other', may: [{ projectId: 'proj-other', permission: '*', scopeId: '*' }], scopeIds: ['common'] },
    };

    // 1. Owner BEFORE Forge capability consent: editor tools only, 0 Forge code tools (user ∩ palette).
    expect(await queryTools([], ownerCaller)).toEqual(['list_pages', 'describe_block']);
    // 2. Owner AFTER Forge capability consent: editor + all 3 Forge code tools.
    expect(await queryTools([approvedForge], ownerCaller)).toEqual(['list_pages', 'describe_block', 'check_code', 'build_draft', 'release_code']);
    // 3. Content-only Editor (even AFTER Forge consent): 0 Forge code tools.
    expect(await queryTools([approvedForge], editorCaller)).toEqual(['list_pages', 'describe_block']);
    // 4. Cross-tenant Bearer token / non-member: 0 editor tools and 0 Forge tools (no cross-tenant schema leak).
    expect(await queryTools([approvedForge], crossTenantCaller)).toEqual([]);
    // 5. Anonymous caller: 0 editor tools and 0 Forge tools.
    expect(await queryTools([approvedForge], null)).toEqual([]);
  });
});
