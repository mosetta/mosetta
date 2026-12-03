import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initCi, parseCiArgs } from '../../cli/src/ci.mjs';
import { push } from '../../cli/src/push.mjs';
import { withPackageVersionOverride } from '../../cli/src/staticBuild.mjs';
import { NodeFileSystem } from '../../cli/src/host/nodeFileSystem.mjs';

const tempDirs: string[] = [];

function makeTempProject({
  pkgName = '@acme/shop',
  project = 'acme',
  paletteId = 'pal_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  version = '1.0.0',
  withPublishFile = true,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-ci-push-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({
    name: pkgName,
    version,
    private: true,
    exports: { './hero': './tiles/hero/hero.component.tsx' },
    mosetta: { title: 'Acme Shop' },
  }, null, 2)}\n`);
  if (withPublishFile) {
    fs.mkdirSync(path.join(dir, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.mosetta', 'publish.json'), `${JSON.stringify({
      targets: {
        default: {
          cabinet: 'https://platform.mosetta.org',
          api: 'https://api.mosetta.org',
          project,
          target: `palettes/${pkgName}`,
          ...(paletteId ? { paletteId } : {}),
        },
      },
    }, null, 2)}\n`);
  }
  fs.mkdirSync(path.join(dir, 'dist/public'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist/private'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist/public/index.json'), '{"version":1,"palettes":{}}');
  fs.writeFileSync(path.join(dir, 'dist/private/index.json'), '{"version":1,"palettes":{}}');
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
    const seenUrls: string[] = [];
    const fetchConflict = withOAuthDiscovery((url, init) => {
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      seenHeaders.push({ project: headers.get('x-mosetta-project'), paletteId: headers.get('x-mosetta-palette-id') });
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        fresh: [],
        same: 0,
        rebuilt: 0,
        kept: 0,
        conflicts: [{ id: '@acme/shop@1.0.0/hero/component', release: '@acme/shop@1.0.0' }],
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
    expect(seenUrls[0]).toBe('https://api.mosetta.org/v1/code/palettes/@acme/shop/plan');
    expect(seenHeaders[0]).toEqual({ project: 'acme', paletteId: 'pal_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });

    const fetchClean = withOAuthDiscovery(() => Promise.resolve(new Response(JSON.stringify({
      ok: true,
      fresh: ['@acme/shop@1.0.1'],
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

  it('auto-builds draft with nextVersion without editing package.json and resyncs remote paletteId in .mosetta/publish.json', async () => {
    const dir = makeTempProject({ version: '1.0.0', paletteId: 'pal_local1111111111111111111111111' });
    const buildCalls: { versionOverride: string | null }[] = [];
    const logs: string[] = [];
    const seenUrls: string[] = [];
    const fetchMock = withOAuthDiscovery((url) => {
      seenUrls.push(url);
      if (url.endsWith('/released')) {
        return Promise.resolve(new Response(JSON.stringify({
          ok: true,
          brand: '@acme/shop',
          released: ['@acme/shop@1.0.0/__palette__/distribution'],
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
          look: 'https://acme.mosetta.org/?previewOverride=%40acme%2Fshop%3Apr-42-v2&previewGrant=k',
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

    expect(seenUrls).toEqual([
      'https://api.mosetta.org/v1/palettes/@acme/shop/released',
      'https://api.mosetta.org/v1/code/palettes/@acme/shop/draft',
    ]);
    expect(buildCalls).toEqual([{ versionOverride: '1.0.1' }]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version).toBe('1.0.0');
    const publishCfg = JSON.parse(fs.readFileSync(path.join(dir, '.mosetta', 'publish.json'), 'utf8'));
    expect(publishCfg.targets.default.paletteId).toBe('pal_remote999999999999999999999999');
    expect(result).toMatchObject({
      draft: 'pr-42-v2',
      channel: 'pr-42',
      revision: 2,
      version: '1.0.1',
      override: '@acme/shop:pr-42-v2',
      replaced: 'pr-42-v1',
      paletteId: 'pal_remote999999999999999999999999',
      paletteIdSynced: true,
    });
    expect(logs.some((l) => l.includes('Synced targets.default.paletteId in .mosetta/publish.json'))).toBe(true);
  });

  it('does not edit .mosetta/publish.json in CI mode when remote paletteId differs, and works file-free via env + CLI overrides', async () => {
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

    const publishCfg = JSON.parse(fs.readFileSync(path.join(dir, '.mosetta', 'publish.json'), 'utf8'));
    expect(publishCfg.targets.default.paletteId).toBe('pal_local1111111111111111111111111');
    expect(logs.some((l) => l.includes('Warning: local .mosetta/publish.json'))).toBe(true);

    // File-free push with CLI overrides beating MOSETTA_* env vars
    const fileFreeDir = makeTempProject({ pkgName: '@acme/file-free', withPublishFile: false });
    const seenUrls: string[] = [];
    const fileFreeFetch = withOAuthDiscovery((url) => {
      seenUrls.push(url);
      return Promise.resolve(Response.json({
        ok: true,
        draft: { id: 'pr-1-v1', channel: 'pr-1', revision: 1, version: '1.0.0', blocks: [] },
        paletteId: 'pal_remote_new',
      }));
    });
    const res = await push(fileFreeDir, {
      draft: true,
      noBuild: true,
      channel: 'pr-1',
      cabinet: 'https://platform.mosetta.org',
      api: 'https://api.mosetta.org',
      targetPath: 'palettes/@acme/file-free',
      project: 'cli-proj',
      paletteId: 'pal_cli',
      authOrigins: ['https://api.mosetta.org'],
      env: {
        MOSETTA_TOKEN: TEST_TOKEN,
        MOSETTA_CABINET: 'https://dead.example.test',
        MOSETTA_API: 'https://dead.example.test',
        MOSETTA_TARGET: 'palettes/@acme/wrong',
        MOSETTA_AUTH_ORIGINS: 'https://dead.example.test',
      },
      fetchImpl: fileFreeFetch,
      log: () => undefined,
    });
    expect(res.override).toBe('@acme/file-free:pr-1-v1');
    expect(seenUrls).toEqual(['https://api.mosetta.org/v1/code/palettes/@acme/file-free/draft']);
    expect(fs.existsSync(path.join(fileFreeDir, '.mosetta', 'publish.json'))).toBe(false);
  });
});
