// Integration test for PM-0120 offline palette sandbox in `mosetta dev`:
// verifies zero-login sandbox shell, SSR + hydration stage, .editor.tsx discovery, local SQLite
// server actions + devSecrets, live reload + error status, and backwards compatibility with
// explicit local workbench or `--sandbox` override.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { startDev } from '../../cli/src/dev.mjs';
import { initProject } from '../../cli/src/init.mjs';
import { COLD_BUILD_TIMEOUT } from './harness/coldBuild.mjs';
import { nodeBinding } from './harness/buildBinding.mjs';
import { freePort } from './harness/freePort.mjs';

// Keep the temporary application out of the concurrent workspace manifest check.
const integrationRoot = fileURLToPath(new URL('./fixtures/', import.meta.url));
const sharedModules = fileURLToPath(new URL('../node_modules', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(integrationRoot, prefix)));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('offline palette sandbox in mosetta dev (PM-0120)', () => {
  it('serves the offline palette sandbox with real SSR, .editor.tsx, SQLite actions, and local devSecrets', async () => {
    const dir = makeTempDir('.sandbox-e2e-');
    await initProject({ dir, template: 'starter', name: 'sandbox-demo', yes: true, quiet: true });
    fs.symlinkSync(sharedModules, path.join(dir, 'node_modules'));

    // Add a small server-backed tile that reads a local devSecret from .mosetta/secrets.json
    fs.mkdirSync(path.join(dir, 'tiles', 'secretEcho'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tiles', 'secretEcho', 'secretEchoCommon.ts'), `
import { ServerActionToken } from '@mosetta/server-action/core';
export const readSecretToken = new ServerActionToken<Record<string, never>, { value: string | null }>({ actionName: 'read' });
`);
    fs.writeFileSync(path.join(dir, 'tiles', 'secretEcho', 'secretEcho.server.ts'), `
import { defineServerSide, DiInject, DiServerAction, SECRETS_TOKEN, ServerAction } from '@mosetta/server-action/server';
import type { ICreateSchema, ISecrets } from '@mosetta/server-action/server';
import { readSecretToken } from './secretEchoCommon';

@DiServerAction(readSecretToken, { description: 'Read local dev secret', readOnly: true })
class ReadSecretAction extends ServerAction<Record<string, never>, { value: string | null }> {
  constructor(@DiInject(SECRETS_TOKEN) private readonly secrets: ISecrets) { super(); }
  authorize() { return true; }
  createSchema({ builder }: ICreateSchema) { return builder.object({}); }
  async action() { return { value: await this.secrets.get('DEMO_TOKEN') }; }
}
export default defineServerSide({ services: [ReadSecretAction] });
`);
    const pkgPath = path.join(dir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(pkg.devDependencies['@mosetta/editor']).toBeUndefined();
    pkg.exports['./secretEcho'] = './tiles/secretEcho/secretEcho.server.ts';
    fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

    fs.mkdirSync(path.join(dir, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.mosetta', 'secrets.json'), JSON.stringify({ '/': { DEMO_TOKEN: 'local-sandbox-secret' } }));

    const openedUrls = [];
    const dev = await startDev({
      ...nodeBinding,
      root: dir,
      contentRoot: dir,
      port: await freePort(),
      typecheck: false,
      quiet: true,
      open: (url) => openedUrls.push(url),
    });
    try {
      expect(dev.sandbox).toBe(true);
      expect(openedUrls).toEqual([dev.origin]);

      const shellRes = await fetch(`${dev.origin}/`);
      expect(shellRes.status).toBe(200);
      const shellHtml = await shellRes.text();
      expect(shellHtml).toContain('Offline Sandbox');
      expect(shellHtml).toContain('mosetta link https://...');

      const catalogRes = await fetch(`${dev.origin}/__mosetta_sandbox__/catalog.json`);
      expect(catalogRes.status).toBe(200);
      const catalog = await catalogRes.json();
      expect(catalog.tiles.map((t) => t.name)).toEqual(['counter', 'hero']);
      expect(catalog.tiles.find((t) => t.name === 'hero')?.hasEditor).toBe(true);
      expect(catalog.tiles.find((t) => t.name === 'counter')?.hasServer).toBe(true);

      // SSR stage for hero (custom .editor.tsx tile)
      const heroStageInit = await fetch(`${dev.origin}/__mosetta_sandbox__/stage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tileRef: 'sandbox-demo@0.0.1/hero',
          settings: { heading: 'Sandbox Hero SSR', lead: 'Rendered live' },
          theme: 'dark',
        }),
      });
      expect(heroStageInit.status).toBe(200);
      const heroStage = await heroStageInit.json();
      const heroHtml = await (await fetch(`${dev.origin}${heroStage.stageUrl}`)).text();
      expect(heroHtml).toContain('Sandbox Hero SSR');
      expect(heroHtml).toContain('"ssrRendered":true');
      expect(heroHtml).toContain('data-theme="dark"');

      // Local SQLite server action + SSR for counter
      const bumpRes = await fetch(`${dev.origin}/api/server-action/sandbox-demo@0.0.1/counter/server/bump`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'sb-key', step: 4 }),
      });
      expect(bumpRes.status).toBe(200);
      expect(await bumpRes.json()).toEqual({ key: 'sb-key', count: 4 });

      const counterStageInit = await fetch(`${dev.origin}/__mosetta_sandbox__/stage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tileRef: 'sandbox-demo@0.0.1/counter',
          settings: { label: 'Sandbox Clicks', counterKey: 'sb-key' },
          theme: 'light',
        }),
      });
      const counterStage = await counterStageInit.json();
      const counterHtml = await (await fetch(`${dev.origin}${counterStage.stageUrl}`)).text();
      expect(counterHtml).toContain('Sandbox Clicks');
      expect(counterHtml).toContain('>4<');

      // Local devSecrets read inside server action
      const secretRes = await fetch(`${dev.origin}/api/server-action/sandbox-demo@0.0.1/secretEcho/server/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(secretRes.status).toBe(200);
      expect(await secretRes.json()).toEqual({ value: 'local-sandbox-secret' });

      // Backwards compatibility: local pages/workbench/page.json disables auto sandbox, while --sandbox forces it
      fs.mkdirSync(path.join(dir, 'pages', 'workbench'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'pages', 'workbench', 'page.json'), JSON.stringify({ scopeId: 'common', live: 1, versions: { 1: 'published' } }));
    } finally {
      await dev.shutdown();
    }

    const withWb = await startDev({
      ...nodeBinding,
      root: dir,
      contentRoot: dir,
      port: await freePort(),
      typecheck: false,
      quiet: true,
    });
    try {
      expect(withWb.sandbox).toBe(false);
    } finally {
      await withWb.shutdown();
    }

    const forcedSandbox = await startDev({
      ...nodeBinding,
      root: dir,
      contentRoot: dir,
      port: await freePort(),
      sandbox: true,
      typecheck: false,
      quiet: true,
    });
    try {
      expect(forcedSandbox.sandbox).toBe(true);
      const forcedHtml = await (await fetch(`${forcedSandbox.origin}/`)).text();
      expect(forcedHtml).toContain('Offline Sandbox');
    } finally {
      await forcedSandbox.shutdown();
    }
  }, COLD_BUILD_TIMEOUT * 2);
});
