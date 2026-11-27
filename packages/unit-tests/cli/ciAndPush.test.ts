import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initCi, parseCiArgs } from '../../cli/src/ci.mjs';
import { push } from '../../cli/src/push.mjs';
import { withPackageVersionOverride } from '../../cli/src/staticBuild.mjs';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';

const tempDirs: string[] = [];

function makeTempProject({ brand = 'acme-shop', project = 'acme', paletteId = 'pal_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', version = '1.0.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ci-push-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: brand, version, private: true }, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'mosetta.json'), `${JSON.stringify({
    ...(paletteId ? { id: paletteId } : {}),
    type: 'library',
    brand,
    publish: {
      default: {
        cabinet: 'https://platform.mosetta.org',
        api: 'https://api.mosetta.org',
        project,
        target: `palettes/${brand}`,
      },
    },
  }, null, 2)}\n`);
  fs.mkdirSync(path.join(dir, 'dist/public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist/private'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist/public/modules.json'), '[]');
  fs.writeFileSync(path.join(dir, 'dist/private/modules.json'), '[]');
  return dir;
}

const TEST_ISSUER = 'https://root.mosetta.org';
const TEST_TOKEN = `${Buffer.from(JSON.stringify({ typ: 'mosetta-access+jwt', alg: 'ES256' })).toString('base64url')}.${
  Buffer.from(JSON.stringify({ v: 1, kind: 'program', iss: TEST_ISSUER, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
}.sig`;

function withOAuthDiscovery(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  return (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const parsed = new URL(url);
    if (parsed.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return Promise.resolve(Response.json({ resource: `${parsed.origin}/mcp`, authorization_servers: [TEST_ISSUER] }));
    }
    if (parsed.pathname === '/.well-known/oauth-authorization-server') {
      return Promise.resolve(Response.json({
        issuer: TEST_ISSUER,
        token_endpoint: `${TEST_ISSUER}/token`,
        registration_endpoint: `${TEST_ISSUER}/register`,
        device_authorization_endpoint: `${TEST_ISSUER}/device_authorization`,
        grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
        code_challenge_methods_supported: ['S256'],
      }));
    }
    return handler(url, init);
  };
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI CI templates, version check, auto-draft build, and palette GUID resync', () => {
  it('parses ci args and writes GitHub/GitLab templates without overwriting existing .gitlab-ci.yml', async () => {
    expect(parseCiArgs(['ci', 'init', 'github', '--branch', 'main', '--pm', 'pnpm'])).toEqual({
      sub: 'init',
      provider: 'github',
      branch: 'main',
      packageManager: 'pnpm',
      overwrite: false,
    });
    const dir = makeTempProject();
    const gh = await initCi(dir, { provider: 'github', quiet: true });
    expect(gh.created).toEqual(['.github/workflows/mosetta.yml']);
    expect(gh.tokenUrl).toBe('https://auth.mosetta.org/account?preset=ci-palette&project=acme&label=GitHub+Actions+%28acme%29');
    expect(fs.existsSync(path.join(dir, '.github/workflows/mosetta.yml'))).toBe(true);

    fs.writeFileSync(path.join(dir, '.gitlab-ci.yml'), 'stages:\n  - test\n');
    const gl = await initCi(dir, { provider: 'gitlab', quiet: true });
    expect(gl.created).toEqual(['.gitlab/mosetta-ci.yml']);
    expect(gl.tokenUrl).toBe('https://auth.mosetta.org/account?preset=ci-palette&project=acme&label=GitLab+CI+%28acme%29');
    expect(gl.includeSnippet).toContain('.gitlab/mosetta-ci.yml');
    expect(fs.readFileSync(path.join(dir, '.gitlab-ci.yml'), 'utf8')).toBe('stages:\n  - test\n');
  });

  it('overrides package.json version in memory without modifying disk', () => {
    const dir = makeTempProject({ version: '1.0.0' });
    const wrapped = withPackageVersionOverride(new NodeFileSystem(), dir, '1.0.1');
    const pkgPath = path.join(dir, 'package.json');
    expect(wrapped.readJson(pkgPath)).toMatchObject({ version: '1.0.1' });
    expect(JSON.parse(wrapped.readFile(pkgPath, 'utf8') as string)).toMatchObject({ version: '1.0.1' });
    expect(JSON.parse(fs.readFileSync(pkgPath, 'utf8'))).toMatchObject({ version: '1.0.0' });
  });

  it('fails push --check on released-version conflicts and passes when clean', async () => {
    const dir = makeTempProject();
    const seenHeaders: Record<string, string | null>[] = [];
    const fetchConflict = withOAuthDiscovery((_url, init) => {
      const headers = new Headers(init?.headers);
      seenHeaders.push({ project: headers.get('x-mosetta-project'), paletteId: headers.get('x-mosetta-palette-id') });
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        fresh: [],
        same: 0,
        rebuilt: 0,
        kept: 0,
        conflicts: [{ id: '_ns_acme-shop_t_component_n_hero_v_1_0_0', release: 'acme-shop@1.0.0' }],
        need: { public: [], private: [] },
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    });

    await expect(push(dir, {
      check: true,
      noBuild: true,
      env: { MOSETTA_TOKEN: TEST_TOKEN },
      fetchImpl: fetchConflict,
      log: () => undefined,
    })).rejects.toThrow(/mosetta version patch/);
    expect(seenHeaders[0]).toEqual({ project: 'acme', paletteId: 'pal_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });

    const fetchClean = withOAuthDiscovery(() => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      fresh: ['acme-shop@1.0.1'],
      same: 0,
      rebuilt: 0,
      kept: 0,
      conflicts: [],
      need: { public: [], private: [] },
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    const result = await push(dir, {
      check: true,
      noBuild: true,
      env: { MOSETTA_TOKEN: JSON.stringify({ issuer: TEST_ISSUER, token_type: 'Bearer', access_token: TEST_TOKEN }) },
      fetchImpl: fetchClean,
      log: () => undefined,
    });
    expect(result).toMatchObject({ ok: true, check: true, conflicts: [] });
  });

  it('auto-builds draft with nextVersion without editing package.json and resyncs remote paletteId locally', async () => {
    const dir = makeTempProject({ version: '1.0.0', paletteId: 'pal_local1111111111111111111111111' });
    const buildCalls: { versionOverride: string | null }[] = [];
    const logs: string[] = [];
    const fetchMock = withOAuthDiscovery((url) => {
      if (url.endsWith('/released')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          brand: 'acme-shop',
          released: ['_ns_acme-shop_t_distribution_n_acme-shop_v_1_0_0'],
          nextVersion: '1.0.1',
          paletteId: 'pal_remote999999999999999999999999',
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.endsWith('/draft')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          draft: { id: 'pr-42-v2', channel: 'pr-42', revision: 2, version: '1.0.1', blocks: ['hero'] },
          replaced: 'pr-42-v1',
          evicted: [],
          look: 'https://acme.mosetta.org/?previewOverride=acme-shop%3Apr-42-v2&previewGrant=k',
          paletteId: 'pal_remote999999999999999999999999',
          paletteIdSynced: true,
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const result = await push(dir, {
      draft: true,
      channel: 'pr-42',
      source: 'github-pr',
      title: 'Hero polish',
      url: 'https://github.com/acme/web/pull/42',
      env: { MOSETTA_TOKEN: TEST_TOKEN },
      fetchImpl: fetchMock,
      buildFn: ({ versionOverride }: { versionOverride: string | null }) => {
        buildCalls.push({ versionOverride });
        return Promise.resolve();
      },
      log: (line: string) => logs.push(line),
    });

    expect(buildCalls).toEqual([{ versionOverride: '1.0.1' }]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version).toBe('1.0.0');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'mosetta.json'), 'utf8')).id).toBe('pal_remote999999999999999999999999');
    expect(result).toMatchObject({
      draft: 'pr-42-v2',
      channel: 'pr-42',
      revision: 2,
      version: '1.0.1',
      override: 'acme-shop:pr-42-v2',
      replaced: 'pr-42-v1',
      paletteId: 'pal_remote999999999999999999999999',
      paletteIdSynced: true,
    });
    expect(logs.some((l) => l.includes('Synced "id" in mosetta.json'))).toBe(true);
  });

  it('does not edit mosetta.json in CI mode when remote paletteId differs, logging a warning instead', async () => {
    const dir = makeTempProject({ paletteId: 'pal_local1111111111111111111111111' });
    const logs: string[] = [];
    const fetchMock = withOAuthDiscovery(() => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      draft: { id: 'mr-7-v1', channel: 'mr-7', revision: 1, version: '1.0.1', blocks: ['hero'] },
      evicted: [],
      paletteId: 'pal_remote999999999999999999999999',
      paletteIdSynced: true,
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    await push(dir, {
      draft: true,
      noBuild: true,
      channel: 'mr-7',
      source: 'gitlab-mr',
      env: { MOSETTA_TOKEN: TEST_TOKEN, CI: 'true' },
      fetchImpl: fetchMock,
      log: (line: string) => logs.push(line),
    });

    expect(JSON.parse(fs.readFileSync(path.join(dir, 'mosetta.json'), 'utf8')).id).toBe('pal_local1111111111111111111111111');
    expect(logs.some((l) => l.includes('Warning: local mosetta.json "id"'))).toBe(true);
  });
});
