import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryDevRuntime, resolveDevSandboxMode } from '../src/dev-runtime';
import { buildSandboxCatalog } from '../src/sandbox/sandboxCatalog';
import { renderSandboxShellHtml } from '../src/sandbox/sandboxHtml';
import {
  buildSandboxStageDocument,
  injectSandboxStageBridge,
  renderClientFallbackStageHtml,
  SANDBOX_PUBLIC_DOC_PREFIX,
  SANDBOX_VERSION_PREFIX,
  SandboxStageStore,
} from '../src/sandbox/sandboxStage';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'mosetta-sandbox-unit-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function buildSampleCatalogFiles(): Map<string, string> {
  return new Map<string, string>([
    ['current/public/index.json', JSON.stringify({
      version: 1,
      palettes: {
        'demo-palette': { latest: '0.1.0', versions: ['0.1.0'], title: 'Demo Palette' },
      },
    })],
    ['current/public/demo-palette@0.1.0/manifest.json', JSON.stringify({
      version: 1,
      pkg: 'demo-palette',
      release: '0.1.0',
      entities: [
        {
          id: 'demo-palette@0.1.0/main/component',
          reference: { namespace: 'demo-palette', name: 'main', type: 'component', version: '0.1.0' },
          isRoot: true,
          assets: [],
          dependencies: ['deps/react@19.2.0'],
        },
        {
          id: 'demo-palette@0.1.0/hero/component',
          reference: { namespace: 'demo-palette', name: 'hero', type: 'component', version: '0.1.0' },
          assets: ['hero.styles.css'],
          dependencies: ['deps/react@19.2.0'],
          hasSettings: true,
          previewSize: 'wide',
          integrity: 'sha256-abc123',
        },
        {
          id: 'demo-palette@0.1.0/hero/editor',
          reference: { namespace: 'demo-palette', name: 'hero', type: 'editor', version: '0.1.0' },
          assets: [],
          dependencies: ['deps/react@19.2.0'],
        },
        {
          id: 'demo-palette@0.1.0/counter/component',
          reference: { namespace: 'demo-palette', name: 'counter', type: 'component', version: '0.1.0' },
          assets: [],
          dependencies: ['deps/react@19.2.0'],
        },
        {
          id: 'demo-palette@0.1.0/counter/server',
          reference: { namespace: 'demo-palette', name: 'counter', type: 'server', version: '0.1.0' },
          assets: [],
          dependencies: [],
        },
        {
          id: 'demo-palette@0.1.0/internalTool/component',
          reference: { namespace: 'demo-palette', name: 'internalTool', type: 'component', version: '0.1.0' },
          internal: true,
          assets: [],
          dependencies: [],
        },
      ],
    })],
    ['current/public/demo-palette@0.1.0/hero/hero.component.json', JSON.stringify({
      settings: {
        type: 'object',
        properties: { heading: { type: 'string' } },
      },
    })],
    ['current/public/deps/index.json', JSON.stringify({
      version: 1,
      entries: {
        'deps/react@19.2.0': {
          id: 'deps/react@19.2.0',
          reference: { namespace: 'deps', name: 'react', type: 'pkg', version: '19.2.0' },
          assets: [],
          dependencies: [],
        },
      },
    })],
  ]);
}

describe('resolveDevSandboxMode', () => {
  it('enables sandbox by default for unlinked palettes without @mosetta/editor or local workbench', () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'thin-palette',
      version: '0.0.1',
      dependencies: { '@mosetta/react': 'latest' },
      devDependencies: { '@mosetta/cli': 'latest' },
    }));
    expect(resolveDevSandboxMode({ root: dir })).toBe(true);
    expect(resolveDevSandboxMode({ root: dir, requested: false })).toBe(false);
    expect(resolveDevSandboxMode({ root: dir, site: 'https://demo.mosetta.dev' })).toBe(false);
    expect(resolveDevSandboxMode({ root: dir, site: 'https://demo.mosetta.dev', requested: true })).toBe(true);
  });

  it('disables sandbox automatically for linked sites, @mosetta/editor, pages/workbench, or imported archives', () => {
    const linkedDir = makeTempDir();
    fs.mkdirSync(path.join(linkedDir, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(linkedDir, '.mosetta', 'publish.json'), JSON.stringify({
      targets: { default: { cabinet: 'https://platform.mosetta.dev', project: 'my-site' } },
    }));
    expect(resolveDevSandboxMode({ root: linkedDir })).toBe(false);
    expect(resolveDevSandboxMode({ root: linkedDir, requested: true })).toBe(true);

    const editorPkgDir = makeTempDir();
    fs.writeFileSync(path.join(editorPkgDir, 'package.json'), JSON.stringify({
      name: 'with-editor',
      devDependencies: { '@mosetta/editor': '0.0.140' },
    }));
    expect(resolveDevSandboxMode({ root: editorPkgDir })).toBe(false);

    const wbDir = makeTempDir();
    fs.mkdirSync(path.join(wbDir, 'pages', 'workbench'), { recursive: true });
    fs.writeFileSync(path.join(wbDir, 'pages', 'workbench', 'page.json'), JSON.stringify({ live: 1 }));
    expect(resolveDevSandboxMode({ root: wbDir })).toBe(false);

    const archiveDir = makeTempDir();
    fs.mkdirSync(path.join(archiveDir, '.mosetta', 'content-profile', 'state', 'archive'), { recursive: true });
    fs.writeFileSync(path.join(archiveDir, '.mosetta', 'content-profile', 'state', 'archive', 'site-archive.json'), '{}');
    expect(resolveDevSandboxMode({ root: archiveDir })).toBe(false);

    const editorBuildDir = makeTempDir();
    const files = new Map<string, string>([
      ['public/index.json', JSON.stringify({ version: 1, palettes: { '@mosetta/editor': { latest: '0.0.140', versions: ['0.0.140'] } } })],
    ]);
    expect(resolveDevSandboxMode({ root: editorBuildDir, files })).toBe(false);
  });
});

describe('sandbox catalog, stage store, and HTML rendering', () => {
  it('stores, updates, and evicts transient stage documents and builds preview documents', () => {
    const store = new SandboxStageStore();
    const doc = buildSandboxStageDocument({
      rootRef: 'demo-palette@0.1.0/main',
      tileRef: 'demo-palette@0.1.0/hero',
      settings: { heading: 'Hi' },
    });
    const rec = store.put(doc, 'dark');
    expect(store.get(rec.id)?.theme).toBe('dark');
    expect(store.getByContentKey(`${SANDBOX_VERSION_PREFIX}${rec.rev}.json`)).toContain('"heading":"Hi"');
    expect(store.getByPublicDocPath(`${SANDBOX_PUBLIC_DOC_PREFIX}${rec.rev}.json`)).toContain('"heading":"Hi"');
    expect(store.getByRevision(rec.rev)?.id).toBe(rec.id);
    expect(store.activate(rec.id)?.id).toBe(rec.id);
    expect(store.get('invalid-id')).toBeNull();

    const updated = store.update(rec.id, { ...doc, updated: true }, 'light');
    expect(updated?.theme).toBe('light');
    expect(updated?.rev).toBeGreaterThan(rec.rev);
    expect(store.getByContentKey(`${SANDBOX_VERSION_PREFIX}${updated!.rev}.json`)).toContain('"updated":true');

    const treeDoc = buildSandboxStageDocument({
      rootRef: 'demo-palette@0.1.0/main',
      tileRef: 'demo-palette@0.1.0/hero',
      previewTree: {
        children: [{ id: 'wrap', reference: 'demo-palette@0.1.0/hero', settings: { heading: 'Tree' }, children: [] }],
      },
    });
    expect((treeDoc.children as { id: string }[])[0].id).toBe('wrap');

    for (let i = 0; i < 36; i += 1) {
      store.put({ id: `doc-${i}` }, 'light');
    }
    expect(store.get(rec.id)).toBeNull();
  });

  it('renders shell HTML, injects stage bridge, and renders no-root fallback', () => {
    const shell = renderSandboxShellHtml('Acme <Tiles>');
    expect(shell).toContain('Acme &lt;Tiles&gt;');
    expect(shell).toContain('mosetta link https://...');
    expect(shell).toContain('data-test-id="sandbox-error-overlay"');

    const bridged = injectSandboxStageBridge('<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>', 'dark');
    expect(bridged).toContain('data-theme="dark"');
    expect(bridged).toContain('mosettaSandboxBridge');

    const fallback = renderClientFallbackStageHtml({ tileRef: 'demo@0.1.0/card', theme: 'light' });
    expect(fallback).toContain('data-theme="light"');
    expect(fallback).toContain('demo@0.1.0/card');
  });

  it('serves sandbox shell, catalog, and stage endpoints through createMemoryDevRuntime without login', async () => {
    const files = buildSampleCatalogFiles();
    const runtime = await createMemoryDevRuntime({ files, sandbox: true });
    try {
      const rootRes = await runtime.fetch('/');
      expect(rootRes.status).toBe(200);
      const html = await rootRes.text();
      expect(html).toContain('Demo Palette');
      expect(html).toContain('Offline Sandbox');

      const catRes = await runtime.fetch('/__mosetta_sandbox__/catalog.json');
      expect(catRes.status).toBe(200);
      const catalog = await catRes.json() as Awaited<ReturnType<typeof buildSandboxCatalog>>;
      expect(catalog.paletteName).toBe('demo-palette');
      expect(catalog.rootRef).toBe('demo-palette@0.1.0/main');
      expect(catalog.tiles.map((t) => t.name)).toEqual(['counter', 'hero']);
      expect(catalog.tiles.find((t) => t.name === 'hero')).toMatchObject({
        hasEditor: true,
        hasStyles: true,
        previewSize: 'wide',
        settingsSchema: { type: 'object', properties: { heading: { type: 'string' } } },
      });
      expect(catalog.tiles.find((t) => t.name === 'counter')?.hasServer).toBe(true);
      expect(catalog.entities.some((e) => e.id === 'deps/react@19.2.0' && e.specKey === 'react')).toBe(true);

      const badStage = await runtime.fetch('/__mosetta_sandbox__/stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      });
      expect(badStage.status).toBe(400);

      const createdRes = await runtime.fetch('/__mosetta_sandbox__/stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tileRef: 'demo-palette@0.1.0/hero',
          settings: { heading: 'Hello Sandbox' },
          theme: 'dark',
        }),
      });
      expect(createdRes.status).toBe(200);
      const created = await createdRes.json() as { stageId: string; previewToken: string; stageUrl: string };
      expect(created.stageId).toMatch(/^sb[a-f0-9]+$/);
      expect(created.stageUrl).toContain('theme=dark');

      const updatedRes = await runtime.fetch(`/__mosetta_sandbox__/stage/${created.stageId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tileRef: 'demo-palette@0.1.0/hero',
          settings: { heading: 'Updated Sandbox' },
          theme: 'light',
        }),
      });
      expect(updatedRes.status).toBe(200);

      const missingUpdate = await runtime.fetch('/__mosetta_sandbox__/stage/sb000000000000', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tileRef: 'demo-palette@0.1.0/hero', settings: {} }),
      });
      expect(missingUpdate.status).toBe(404);
    } finally {
      await runtime.close();
    }
  });
});
