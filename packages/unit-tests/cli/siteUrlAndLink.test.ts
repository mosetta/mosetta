import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject, parseInitArgs } from '../../cli/src/init.mjs';
import { linkPublishTarget, readPublishConfig } from '../../cli/src/login.mjs';
import { isSiteUrl, parseSiteTargetUrl, resolveLinkedSiteTarget } from '../../cli/src/siteUrl.mjs';
import { CREATE_MOSETTA_HELP } from '../../create-mosetta/src/createMosetta.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('siteUrl parsing, mosetta link <url>, and create-mosetta --site <url>', () => {
  it('parses Mosetta Cloud, stage-cf, stage-vps, self-host, and loopback site URLs', () => {
    expect(isSiteUrl('https://demo.mosetta.link')).toBe(true);
    expect(isSiteUrl('demo')).toBe(false);

    expect(parseSiteTargetUrl('https://shop.mosetta.app/about')).toMatchObject({
      siteOrigin: 'https://shop.mosetta.app',
      subdomain: 'shop',
      cabinet: 'https://platform.mosetta.org',
      api: 'https://api.mosetta.org',
      codeOrigin: 'https://code.mosetta.org',
    });

    expect(parseSiteTargetUrl('https://demo.mosetta.dev')).toMatchObject({
      siteOrigin: 'https://demo.mosetta.dev',
      subdomain: 'demo',
      cabinet: 'https://platform.mosetta.dev',
      api: 'https://api.mosetta.dev',
      codeOrigin: 'https://code.mosetta.dev',
    });

    expect(parseSiteTargetUrl('https://demo.mosetta.link')).toMatchObject({
      siteOrigin: 'https://demo.mosetta.link',
      subdomain: 'demo',
      cabinet: 'https://platform.mosetta.link',
      api: 'https://api.mosetta.link',
      codeOrigin: 'https://code.mosetta.link',
    });

    expect(parseSiteTargetUrl('https://docs.acme.io')).toMatchObject({
      siteOrigin: 'https://docs.acme.io',
      subdomain: 'docs',
      cabinet: 'https://platform.acme.io',
      api: 'https://api.acme.io',
      codeOrigin: 'https://code.acme.io',
    });

    expect(parseSiteTargetUrl('http://127.0.0.1:4321')).toMatchObject({
      siteOrigin: 'http://127.0.0.1:4321',
      isLoopback: true,
    });

    expect(() => parseSiteTargetUrl('http://demo.mosetta.link')).toThrow(/https:\/\//);
    expect(() => parseSiteTargetUrl('https://user:pass@demo.mosetta.link')).toThrow(/credentials/);
  });

  it('links .mosetta/publish.json with siteUrl via linkPublishTarget and resolves it for mosetta dev', async () => {
    const dir = makeTempDir('cli-link-url-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'acme-widgets', version: '0.0.1' }));

    const linked = await linkPublishTarget({
      root: dir,
      site: 'https://demo.mosetta.link',
      force: true,
    });
    expect(linked.linked).toBe(true);
    expect(linked.entry).toMatchObject({
      cabinet: 'https://platform.mosetta.link',
      api: 'https://api.mosetta.link',
      project: 'demo',
      siteUrl: 'https://demo.mosetta.link',
      target: 'palettes/acme-widgets',
    });

    const resolved = resolveLinkedSiteTarget(dir);
    expect(resolved).toEqual({
      siteOrigin: 'https://demo.mosetta.link',
      subdomain: 'demo',
      cabinet: 'https://platform.mosetta.link',
      api: 'https://api.mosetta.link',
      codeOrigin: 'https://code.mosetta.link',
    });

    // Explicit --site overrides linked target
    const explicit = resolveLinkedSiteTarget(dir, { site: 'https://other.mosetta.dev' });
    expect(explicit?.siteOrigin).toBe('https://other.mosetta.dev');
    expect(explicit?.cabinet).toBe('https://platform.mosetta.dev');
  });

  it('scaffolds a thin repo linked to --site <url> via initProject / create-mosetta without @mosetta/editor', async () => {
    const parsed = parseInitArgs(['init', 'my-palette', '--template', 'starter', '--site', 'https://demo.mosetta.link', '--yes']);
    expect(parsed).toMatchObject({
      dir: 'my-palette',
      template: 'starter',
      site: 'https://demo.mosetta.link',
      yes: true,
    });
    expect(CREATE_MOSETTA_HELP).toContain('--site <url>');

    const parent = makeTempDir('cli-init-site-');
    const res = await initProject({
      cwd: parent,
      dir: 'my-palette',
      template: 'starter',
      site: 'https://demo.mosetta.link',
      yes: true,
      quiet: true,
    });
    const pkg = JSON.parse(fs.readFileSync(path.join(res.dir, 'package.json'), 'utf8'));
    expect(pkg.devDependencies['@mosetta/editor']).toBeUndefined();

    const { exists, config } = readPublishConfig(res.dir);
    expect(exists).toBe(true);
    expect(config.targets.default).toMatchObject({
      cabinet: 'https://platform.mosetta.link',
      api: 'https://api.mosetta.link',
      project: 'demo',
      siteUrl: 'https://demo.mosetta.link',
      target: 'palettes/my-palette',
    });
  });
});
