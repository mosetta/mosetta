import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CLOUD_API,
  DEFAULT_CLOUD_CABINET,
  brandMismatchWarning,
  brandTargetMismatch,
  discoverSiblingApi,
  linkPublishTarget,
  login,
  pinnedSiblingApi,
  siblingApiCandidate,
} from '../../cli/src/login.mjs';
import { credentialPath, readCredential, writeCredential } from '../../cli/src/oauthCredentials.mjs';
import { releasedIdsOf, resolveAutoReleased } from '../../cli/src/staticBuild.mjs';
import { push } from '../../cli/src/push.mjs';
import { siteCommand, siteSummaryLines } from '../../cli/src/site.mjs';
import { doctorLinesOf, parseDoctorArgs, runDoctor } from '../../cli/src/doctor.mjs';
import { deviceFixture } from '../identity/deviceFixture';

const tempDirs: string[] = [];

function urlOf(input: RequestInfo | URL): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.href : input;
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Item #3 — RFC 9728 sibling API discovery', () => {
  it('derives sibling api.<domain> candidates only for platform.<domain> cabinets', () => {
    expect(siblingApiCandidate('https://platform.vps.example')).toBe('https://api.vps.example');
    expect(siblingApiCandidate('https://platform.vps.example:8443')).toBe('https://api.vps.example:8443');
    expect(siblingApiCandidate('https://vps.example')).toBeNull();
    expect(siblingApiCandidate('https://platform.')).toBeNull();
    expect(siblingApiCandidate('not-a-url')).toBeNull();
  });

  it('returns known cloud APIs without probing and validates RFC 9728 metadata for self-hosted VPS', async () => {
    const neverFetch = vi.fn(() => {
      throw new Error('must not probe known cloud cabinets');
    }) as unknown as typeof fetch;
    expect(await discoverSiblingApi(DEFAULT_CLOUD_CABINET, 'https://root.mosetta.org', neverFetch)).toBe(DEFAULT_CLOUD_API);
    expect(await discoverSiblingApi('https://platform.mosetta.dev', 'https://root.mosetta.dev', neverFetch)).toBe('https://api.mosetta.dev');
    expect(neverFetch).not.toHaveBeenCalled();

    // Valid RFC 9728 sibling discovery
    const okFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      expect(urlOf(input)).toBe('https://api.vps.test/.well-known/oauth-protected-resource/mcp');
      expect(init?.redirect).toBe('manual');
      expect(init?.credentials).toBe('omit');
      return Promise.resolve(Response.json({
        resource: 'https://api.vps.test/mcp',
        authorization_servers: ['https://root.vps.test'],
      }));
    }) as unknown as typeof fetch;
    expect(await discoverSiblingApi('https://platform.vps.test', 'https://root.vps.test', okFetch)).toBe('https://api.vps.test');

    // Issuer mismatch -> null
    const wrongIssuer = vi.fn(() => Promise.resolve(Response.json({
      resource: 'https://api.vps.test/mcp',
      authorization_servers: ['https://evil.test'],
    }))) as unknown as typeof fetch;
    expect(await discoverSiblingApi('https://platform.vps.test', 'https://root.vps.test', wrongIssuer)).toBeNull();

    // Redirect / non-200 / network error -> null (never throws)
    const redirectFetch = vi.fn(() => Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://evil.test' } }))) as unknown as typeof fetch;
    expect(await discoverSiblingApi('https://platform.vps.test', 'https://root.vps.test', redirectFetch)).toBeNull();

    const networkError = vi.fn(() => Promise.reject(new Error('ECONNREFUSED'))) as unknown as typeof fetch;
    expect(await discoverSiblingApi('https://platform.vps.test', 'https://root.vps.test', networkError)).toBeNull();
  });

  it('auto-discovers and pins sibling API during login, then reuses it in linkPublishTarget and site create', async () => {
    const cabinet = 'https://platform.vps.test';
    const api = 'https://api.vps.test';
    const f = await deviceFixture(true, cabinet);
    const configDir = makeTempDir('mosetta-vps-cfg-');
    const appDir = makeTempDir('mosetta-vps-app-');
    try {
      fs.writeFileSync(path.join(appDir, 'mosetta.json'), JSON.stringify({ type: 'library', brand: 'demo' }));
      let consent: Promise<void> | null = null;
      const fetchImpl: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.origin === cabinet && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: `${cabinet}/mcp`, authorization_servers: [cabinet] });
        }
        if (url.origin === api && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: `${api}/mcp`, authorization_servers: [cabinet] });
        }
        return await f.oauth.handle(req) ?? await f.browser.handle(req) ?? new Response(null, { status: 404 });
      };

      const signedIn = await login(cabinet, {
        dir: configDir,
        fetchImpl,
        now: () => f.now() * 1e3,
        log: () => undefined,
        open: (location: string) => {
          const code = new URL(location).searchParams.get('user_code')!;
          consent = (async () => {
            const callback = await f.approve(code);
            await f.browser.handle(new Request(callback));
          })();
        },
        sleep: async (ms: number) => {
          await consent;
          f.advance(ms / 1e3);
        },
      });

      expect(signedIn.api).toBe(api);
      const saved = readCredential(credentialPath(configDir, cabinet));
      expect(saved.destinations).toEqual([cabinet, api]);
      expect(pinnedSiblingApi(cabinet, saved.destinations)).toBe(api);
      expect(pinnedSiblingApi(cabinet, [cabinet])).toBeNull();

      // linkPublishTarget picks up pinned sibling API without passing api explicitly
      const linked = await linkPublishTarget({
        root: appDir,
        cabinet,
        site: 'demo',
        dir: configDir,
        env: {},
        log: () => undefined,
      });
      expect(linked.linked).toBe(true);
      expect(linked.entry?.api).toBe(api);

      // siteCommand (`site create`) also picks up pinned sibling API from held.destinations
      const siteAppDir = makeTempDir('mosetta-vps-site-app-');
      fs.writeFileSync(path.join(siteAppDir, 'mosetta.json'), JSON.stringify({ type: 'library', brand: 'new-vps-site' }));
      const siteFetch: typeof fetch = async (input, init) => {
        const req = new Request(input, init);
        const url = new URL(req.url);
        if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
          return Response.json({ resource: `${url.origin}/mcp`, authorization_servers: [cabinet] });
        }
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          return await f.oauth.handle(req) ?? new Response(null, { status: 404 });
        }
        if (url.pathname === '/api/server-action/' && req.method === 'GET') {
          return Response.json({ modules: [{ module: '_ns_cabinet_t_server_n_projects_v_0_0_1', actions: ['createSite'] }] });
        }
        if (url.pathname === '/api/server-action/_ns_cabinet_t_server_n_projects_v_0_0_1/createSite' && req.method === 'POST') {
          return Response.json({ ok: true, id: 's-1', subdomain: 'new-vps-site', host: 'new-vps-site.vps.test' });
        }
        return new Response(null, { status: 404 });
      };

      const created = await siteCommand(siteAppDir, {
        sub: 'create',
        name: 'new-vps-site',
        cabinet,
        dir: configDir,
        env: {},
        fetchImpl: siteFetch,
      });
      expect('api' in created ? created.api : undefined).toBe(api);
      const written = JSON.parse(fs.readFileSync(path.join(siteAppDir, 'mosetta.json'), 'utf8'));
      expect(written.publish.default).toEqual({
        cabinet,
        api,
        project: 'new-vps-site',
        target: 'palettes/new-vps-site',
      });
    } finally {
      f.close();
    }
  });
});

describe('Item #2 — Auto-fetch released IDs in mosetta build', () => {
  it('releasedIdsOf parses descriptor arrays, { released } objects, and rejects invalid shapes', async () => {
    const dir = makeTempDir('mosetta-released-file-');
    const arrFile = path.join(dir, 'modules.json');
    const objFile = path.join(dir, 'released.json');
    const badFile = path.join(dir, 'bad.json');
    fs.writeFileSync(arrFile, JSON.stringify([{ id: 'mod-a' }, { id: 'mod-b' }]));
    fs.writeFileSync(objFile, JSON.stringify({ released: ['mod-c', 'mod-d'] }));
    fs.writeFileSync(badFile, JSON.stringify({ wrong: true }));

    expect(await releasedIdsOf(arrFile)).toEqual(new Set(['mod-a', 'mod-b']));
    expect(await releasedIdsOf(objFile)).toEqual(new Set(['mod-c', 'mod-d']));
    await expect(releasedIdsOf(badFile)).rejects.toThrow(/is not a tile host descriptor/);

    const httpFetch = vi.fn(() => Promise.resolve(Response.json({ released: ['pkg-1', 'pkg-2'] }))) as unknown as typeof fetch;
    expect(await releasedIdsOf('https://api.example.test/v1/palettes/acme/released', { fetchImpl: httpFetch }))
      .toEqual(new Set(['pkg-1', 'pkg-2']));
  });

  it('skips non-palette targets (such as platform) and supports explicit, authenticated, public fallback, and offline modes', async () => {
    const root = makeTempDir('mosetta-auto-released-');

    // 1. target: "platform" must return null without network calls
    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({
      brand: 'platform',
      publish: { default: { cabinet: DEFAULT_CLOUD_CABINET, api: DEFAULT_CLOUD_API, target: 'platform' } },
    }));
    const forbiddenFetch = vi.fn(() => {
      throw new Error('must not fetch for platform target');
    }) as unknown as typeof fetch;
    expect(await resolveAutoReleased(root, { fetchImpl: forbiddenFetch })).toBeNull();
    expect(forbiddenFetch).not.toHaveBeenCalled();

    // 2. Explicit publish.default.released file
    const localCatalog = path.join(root, 'catalog.json');
    fs.writeFileSync(localCatalog, JSON.stringify([{ id: 'explicit-1' }]));
    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({
      brand: 'acme',
      publish: { default: { cabinet: DEFAULT_CLOUD_CABINET, api: DEFAULT_CLOUD_API, target: 'palettes/acme', released: localCatalog } },
    }));
    const fromExplicit = await resolveAutoReleased(root, { fetchImpl: forbiddenFetch });
    expect(fromExplicit).toEqual({ ids: new Set(['explicit-1']), source: localCatalog });

    // 3. Step A: authenticated /v1/palettes/<brand>/released
    const cfgDir = makeTempDir('mosetta-auto-rel-cfg-');
    const accessToken = `${Buffer.from(JSON.stringify({ typ: 'mosetta-access+jwt', alg: 'ES256' })).toString('base64url')}.${
      Buffer.from(JSON.stringify({ v: 1, kind: 'program', iss: 'https://root.mosetta.org', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')
    }.sig`;
    writeCredential(credentialPath(cfgDir, DEFAULT_CLOUD_CABINET), {
      version: 1,
      installation: DEFAULT_CLOUD_CABINET,
      issuer: 'https://root.mosetta.org',
      clientId: 'cli-1',
      state: 'ready',
      destinations: [DEFAULT_CLOUD_CABINET, DEFAULT_CLOUD_API],
      accessToken,
      refreshToken: 'r'.repeat(43),
      accessExpiresAt: Date.now() + 600_000,
      sessionExpiresAt: Date.now() + 86_400_000,
    });
    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({
      brand: 'acme',
      publish: { default: { cabinet: DEFAULT_CLOUD_CABINET, api: DEFAULT_CLOUD_API, target: 'palettes/acme' } },
    }));
    const authFetch: typeof fetch = (input, init) => {
      const url = new URL(urlOf(input));
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return Promise.resolve(Response.json({ resource: `${DEFAULT_CLOUD_CABINET}/mcp`, authorization_servers: ['https://root.mosetta.org'] }));
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return Promise.resolve(Response.json({
          issuer: 'https://root.mosetta.org',
          token_endpoint: 'https://root.mosetta.org/token',
          registration_endpoint: 'https://root.mosetta.org/register',
          device_authorization_endpoint: 'https://root.mosetta.org/device_authorization',
          grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
          code_challenge_methods_supported: ['S256'],
        }));
      }
      if (url.href === 'https://api.mosetta.org/v1/palettes/acme/released') {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${accessToken}`);
        return Promise.resolve(Response.json({ released: ['plat-1', 'acme-0'] }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const fromAuth = await resolveAutoReleased(root, { dir: cfgDir, env: {}, fetchImpl: authFetch });
    expect(fromAuth).toEqual({
      ids: new Set(['plat-1', 'acme-0']),
      source: 'https://api.mosetta.org/v1/palettes/acme/released',
    });

    // 4. Step B: public fallback to code.<domain>/platform/modules.json when not signed in
    const emptyCfgDir = makeTempDir('mosetta-auto-rel-empty-');
    const publicFetch: typeof fetch = (input) => {
      const url = new URL(urlOf(input));
      if (url.href === 'https://code.mosetta.org/platform/modules.json') {
        return Promise.resolve(Response.json([{ id: 'plat-public-1' }]));
      }
      return Promise.resolve(new Response(null, { status: 500 }));
    };
    const fromPublic = await resolveAutoReleased(root, { dir: emptyCfgDir, env: {}, fetchImpl: publicFetch });
    expect(fromPublic).toEqual({
      ids: new Set(['plat-public-1']),
      source: 'https://code.mosetta.org/platform/modules.json',
    });

    // 5. Offline failure logs hint and returns null
    const logs: string[] = [];
    const offlineFetch: typeof fetch = () => Promise.reject(new Error('network down'));
    const offline = await resolveAutoReleased(root, {
      dir: emptyCfgDir,
      env: {},
      fetchImpl: offlineFetch,
      log: (line: string) => logs.push(line),
    });
    expect(offline).toBeNull();
    expect(logs.join('\n')).toContain('--standalone');
  });
});

describe('Item #5 — brand vs publish.<target>.target mismatch detection', () => {
  it('detects mismatch in brandTargetMismatch, warns on link & site summary, and fails fast in push before network', async () => {
    expect(brandTargetMismatch({ brand: 'acme' }, { target: 'palettes/other' })).toEqual({ brand: 'acme', palette: 'other' });
    expect(brandTargetMismatch({ brand: 'acme' }, { target: 'palettes/acme' })).toBeNull();
    expect(brandTargetMismatch({ brand: 'acme' }, { target: 'platform' })).toBeNull();

    const root = makeTempDir('mosetta-brand-mismatch-');
    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({ type: 'library', brand: 'my-local-brand' }));

    // Multi-brand linking: linking a custom brand to project "other-site" targets palettes/my-local-brand cleanly
    const linkedMulti = await linkPublishTarget({
      root,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      site: 'other-site',
      log: () => undefined,
    });
    expect(linkedMulti.linked).toBe(true);
    expect(linkedMulti.entry).toMatchObject({ project: 'other-site', target: 'palettes/my-local-brand' });

    // Explicit forced mismatch (namespace !== brand): warns on link & site summary, and fails fast in push before network
    const logs: string[] = [];
    const linked = await linkPublishTarget({
      root,
      cabinet: DEFAULT_CLOUD_CABINET,
      api: DEFAULT_CLOUD_API,
      site: 'other-site',
      namespace: 'other-site',
      force: true,
      log: (line: string) => logs.push(line),
    });
    expect('brandMismatch' in linked ? linked.brandMismatch : undefined).toEqual({ brand: 'my-local-brand', palette: 'other-site' });
    expect(logs.join('\n')).toContain(brandMismatchWarning({ brand: 'my-local-brand', palette: 'other-site' }));

    const summary = siteSummaryLines({
      sub: 'create',
      cabinet: DEFAULT_CLOUD_CABINET,
      site: { subdomain: 'other-site', raw: { host: 'other-site.mosetta.site' } },
      linked,
    }).join('\n');
    expect(summary).toContain('Warning: mosetta.json "brand" ("my-local-brand")');

    // push must throw BEFORE calling fetchImpl or checking tokens
    const neverFetch = vi.fn(() => {
      throw new Error('push must fail before hitting network');
    }) as unknown as typeof fetch;
    await expect(push(root, { fetchImpl: neverFetch, env: {}, log: () => undefined }))
      .rejects.toThrow(/mosetta\.json "brand" \("my-local-brand"\) does not match publish\.default\.target \("palettes\/other-site"\)/);
    expect(neverFetch).not.toHaveBeenCalled();
  });
});

describe('Item #8a — mosetta doctor', () => {
  it('parses doctor flags accurately', () => {
    expect(parseDoctorArgs(['doctor'])).toEqual({ target: 'default', offline: false, json: false });
    expect(parseDoctorArgs(['doctor', '--target', 'stage', '--offline', '--json', '--root', '/tmp/x'])).toEqual({
      target: 'stage',
      offline: true,
      json: true,
    });
  });

  it('passes all checks for a healthy project and never leaks tokens or local secrets', async () => {
    const root = makeTempDir('mosetta-doctor-ok-');
    const cfgDir = makeTempDir('mosetta-doctor-cfg-');
    const now = Date.UTC(2026, 10, 26, 12, 0, 0);

    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({
      type: 'library',
      brand: 'acme',
      publish: {
        default: {
          cabinet: DEFAULT_CLOUD_CABINET,
          api: DEFAULT_CLOUD_API,
          site: 'acme',
          target: 'palettes/acme',
        },
      },
    }));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'acme', version: '0.1.0' }));
    fs.mkdirSync(path.join(root, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(root, '.mosetta', 'secrets.json'), JSON.stringify({
      '/acme': { API_KEY: 'top-secret-local-value' },
    }));
    fs.mkdirSync(path.join(root, 'dist', 'public'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'public', 'modules.json'), '[]');

    writeCredential(credentialPath(cfgDir, DEFAULT_CLOUD_CABINET), {
      version: 1,
      installation: DEFAULT_CLOUD_CABINET,
      issuer: 'https://root.mosetta.org',
      clientId: 'cli-1',
      state: 'ready',
      destinations: [DEFAULT_CLOUD_CABINET, DEFAULT_CLOUD_API],
      accessToken: 'super-secret-access-token',
      refreshToken: 'r'.repeat(43),
      accessExpiresAt: now + 600_000,
      sessionExpiresAt: now + 10 * 86_400_000,
    });

    const okFetch = vi.fn(() => Promise.resolve(Response.json({ ok: true }))) as unknown as typeof fetch;
    const report = await runDoctor(root, {
      dir: cfgDir,
      env: {},
      fetchImpl: okFetch,
      now: () => now,
      nodeVersion: '22.15.0',
    });

    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.status === 'pass')).toBe(true);
    const rendered = `${JSON.stringify(report)}\n${doctorLinesOf(report).join('\n')}`;
    expect(rendered).not.toContain('top-secret-local-value');
    expect(rendered).not.toContain('super-secret-access-token');
    expect(rendered).toContain('1 local secret(s)');
    expect(rendered).toContain('2026-12-06');
    expect(okFetch).toHaveBeenCalledTimes(2);
  });

  it('reports failures for old Node, brand mismatch, expired/uncertain/unpinned auth, unreachable host, and malformed secrets', async () => {
    const root = makeTempDir('mosetta-doctor-fail-');
    const cfgDir = makeTempDir('mosetta-doctor-fail-cfg-');
    const now = Date.UTC(2026, 10, 26, 12, 0, 0);

    fs.writeFileSync(path.join(root, 'mosetta.json'), JSON.stringify({
      type: 'library',
      brand: 'local-brand',
      publish: {
        default: {
          cabinet: DEFAULT_CLOUD_CABINET,
          api: DEFAULT_CLOUD_API,
          site: 'remote-site',
          target: 'palettes/remote-site',
        },
      },
    }));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', version: 'not-semver' }));
    fs.mkdirSync(path.join(root, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(root, '.mosetta', 'secrets.json'), '{not-json');

    // Unpinned API origin in saved credential
    writeCredential(credentialPath(cfgDir, DEFAULT_CLOUD_CABINET), {
      version: 1,
      installation: DEFAULT_CLOUD_CABINET,
      issuer: 'https://root.mosetta.org',
      clientId: 'cli-1',
      state: 'ready',
      destinations: [DEFAULT_CLOUD_CABINET],
      accessToken: 'tok',
      refreshToken: 'r'.repeat(43),
      accessExpiresAt: now + 600_000,
      sessionExpiresAt: now + 86_400_000,
    });

    const failFetch = vi.fn(() => Promise.resolve(new Response('down', { status: 503 }))) as unknown as typeof fetch;
    const report = await runDoctor(root, {
      dir: cfgDir,
      env: {},
      fetchImpl: failFetch,
      now: () => now,
      nodeVersion: '22.14.9',
    });

    expect(report.ok).toBe(false);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    expect(byId.node.status).toBe('fail');
    expect(byId.package.status).toBe('warn');
    expect(byId['brand-match'].status).toBe('fail');
    expect(byId.auth.status).toBe('fail');
    expect(byId.auth.message).toContain('not pinned');
    expect(byId.connectivity.status).toBe('fail');
    expect(byId['local-secrets'].status).toBe('fail');
    expect(byId.build.status).toBe('warn');

    const lines = doctorLinesOf(report);
    expect(lines.some((line) => line.startsWith('[FAIL] node:'))).toBe(true);
    expect(lines.some((line) => line.startsWith('[WARN] build:'))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/^Summary:/);

    // Offline mode skips connectivity probe and tests uncertain / expired auth + MOSETTA_TOKEN
    writeCredential(credentialPath(cfgDir, DEFAULT_CLOUD_CABINET), {
      version: 1,
      installation: DEFAULT_CLOUD_CABINET,
      issuer: 'https://root.mosetta.org',
      clientId: 'cli-1',
      state: 'uncertain',
      destinations: [DEFAULT_CLOUD_CABINET, DEFAULT_CLOUD_API],
      accessToken: 'tok',
      refreshToken: 'r'.repeat(43),
      accessExpiresAt: now + 600_000,
      sessionExpiresAt: now + 86_400_000,
    });
    const noNetFetch = vi.fn(() => {
      throw new Error('must not probe in offline mode');
    }) as unknown as typeof fetch;
    const uncertainReport = await runDoctor(root, {
      dir: cfgDir,
      env: {},
      offline: true,
      fetchImpl: noNetFetch,
      now: () => now,
      nodeVersion: '24.0.0',
    });
    expect(uncertainReport.checks.find((c) => c.id === 'connectivity')).toBeUndefined();
    expect(uncertainReport.checks.find((c) => c.id === 'auth')?.status).toBe('fail');
    expect(uncertainReport.checks.find((c) => c.id === 'auth')?.hint).toContain('mosetta logout && mosetta login');

    // MOSETTA_TOKEN env var passes auth without leaking token value
    const envReport = await runDoctor(root, {
      dir: cfgDir,
      env: { MOSETTA_TOKEN: 'env-secret-jwt-value' },
      offline: true,
      fetchImpl: noNetFetch,
      now: () => now,
      nodeVersion: '24.0.0',
    });
    expect(envReport.checks.find((c) => c.id === 'auth')?.status).toBe('pass');
    expect(JSON.stringify(envReport)).not.toContain('env-secret-jwt-value');
  });
});
