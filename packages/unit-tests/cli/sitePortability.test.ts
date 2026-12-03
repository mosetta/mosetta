import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exportSiteCli,
  exportSummaryLines,
  importSiteCli,
  importSummaryLines,
  parseExportArgs,
  parseImportArgs,
} from '../../cli/src/portability.mjs';
import { credentialPath, writeCredential } from '../../cli/src/oauthCredentials.mjs';

const tempDirs: string[] = [];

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

const validAccessToken = `${Buffer.from(JSON.stringify({ typ: 'mosetta-access+jwt', alg: 'ES256' })).toString('base64url')}.${
  Buffer.from(JSON.stringify({ v: 1, kind: 'program', iss: 'https://root.example.org', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')
}.signature`;

function withDiscovery(handler: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return Promise.resolve(Response.json({
        resource: `${url.origin}/mcp`,
        authorization_servers: ['https://root.example.org'],
      }));
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Promise.resolve(Response.json({
        issuer: 'https://root.example.org',
        token_endpoint: 'https://root.example.org/token',
        registration_endpoint: 'https://root.example.org/register',
        device_authorization_endpoint: 'https://root.example.org/device_authorization',
        grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'],
        code_challenge_methods_supported: ['S256'],
      }));
    }
    return handler(input, init);
  };
}

function seedCredential(configDir: string, installation: string, destinations: string[]): void {
  writeCredential(credentialPath(configDir, installation), {
    version: 1,
    installation,
    issuer: 'https://root.example.org',
    clientId: 'cli-test',
    state: 'ready',
    destinations,
    accessToken: validAccessToken,
    refreshToken: 'r'.repeat(43),
    accessExpiresAt: Date.now() + 600_000,
    sessionExpiresAt: Date.now() + 86_400_000,
  });
}

describe('mosetta export / import argument parsing', () => {
  it('parses export args with defaults and explicit flags', () => {
    expect(parseExportArgs(['export', 'acme'])).toEqual({
      site: 'acme',
      out: undefined,
      cabinet: undefined,
      target: 'default',
    });

    expect(parseExportArgs([
      'export',
      'acme',
      '--out',
      'backups/acme.tar.gz',
      '--cabinet',
      'https://platform.mosetta.dev',
      '--target',
      'stage',
      '--root',
      '/tmp/workspace',
    ])).toEqual({
      site: 'acme',
      out: 'backups/acme.tar.gz',
      cabinet: 'https://platform.mosetta.dev',
      target: 'stage',
    });

    expect(parseExportArgs(['export'])).toEqual({
      site: null,
      out: undefined,
      cabinet: undefined,
      target: 'default',
    });
  });

  it('parses import args with --site flag and positional fallback', () => {
    expect(parseImportArgs([
      'import',
      'backups/acme.tar.gz',
      '--site',
      'beta',
      '--cabinet',
      'https://platform.mosetta.dev',
      '--target',
      'stage',
      '--root',
      '/tmp/workspace',
    ])).toEqual({
      file: 'backups/acme.tar.gz',
      site: 'beta',
      cabinet: 'https://platform.mosetta.dev',
      target: 'stage',
    });

    expect(parseImportArgs(['import', 'acme.mosetta-site.tar.gz', 'beta'])).toEqual({
      file: 'acme.mosetta-site.tar.gz',
      site: 'beta',
      cabinet: undefined,
      target: 'default',
    });

    expect(parseImportArgs(['import', '--site', 'beta', 'acme.mosetta-site.tar.gz'])).toEqual({
      file: 'acme.mosetta-site.tar.gz',
      site: 'beta',
      cabinet: undefined,
      target: 'default',
    });

    expect(parseImportArgs(['import'])).toEqual({
      file: null,
      site: null,
      cabinet: undefined,
      target: 'default',
    });
  });
});

describe('exportSiteCli', () => {
  it('downloads archive bytes with Bearer token to default and nested --out paths', async () => {
    const root = makeTempDir('mosetta-export-root-');
    const configDir = makeTempDir('mosetta-export-cfg-');
    const cabinet = 'https://platform.example.org';
    seedCredential(configDir, cabinet, [cabinet]);

    const archivePayload = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const calls: Array<{ url: string; method: string; auth: string | null; accept: string | null }> = [];
    const fetchImpl = withDiscovery((input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? 'GET',
        auth: headers.get('authorization'),
        accept: headers.get('accept'),
      });
      return Promise.resolve(new Response(archivePayload, {
        status: 200,
        headers: { 'content-type': 'application/gzip' },
      }));
    });

    // Default output path: <root>/<site>.mosetta-site.tar.gz
    const first = await exportSiteCli(root, {
      site: 'acme',
      cabinet,
      dir: configDir,
      env: {},
      fetchImpl,
    });

    expect(first).toEqual({
      site: 'acme',
      cabinet,
      outPath: path.join(root, 'acme.mosetta-site.tar.gz'),
      bytes: archivePayload.byteLength,
    });
    expect(new Uint8Array(fs.readFileSync(first.outPath))).toEqual(archivePayload);
    expect(calls[0]).toEqual({
      url: 'https://platform.example.org/__mosetta__/sites/acme/site-export',
      method: 'GET',
      auth: `Bearer ${validAccessToken}`,
      accept: 'application/gzip',
    });
    expect(exportSummaryLines(first)).toEqual([
      `Exported site "acme" from ${cabinet} -> ${first.outPath} (8 B)`,
    ]);

    // Nested --out path creates parent directories automatically
    const second = await exportSiteCli(root, {
      site: 'acme',
      out: 'nested/backups/custom.tar.gz',
      cabinet,
      dir: configDir,
      env: {},
      fetchImpl,
    });

    expect(second.outPath).toBe(path.join(root, 'nested/backups/custom.tar.gz'));
    expect(new Uint8Array(fs.readFileSync(second.outPath))).toEqual(archivePayload);
  });

  it('resolves cabinet from .mosetta/publish.json target and follows pinned 308 redirects', async () => {
    const root = makeTempDir('mosetta-export-target-');
    const configDir = makeTempDir('mosetta-export-target-cfg-');
    fs.mkdirSync(path.join(root, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(root, '.mosetta', 'publish.json'), JSON.stringify({
      targets: {
        stage: { cabinet: 'https://example.org' },
      },
    }));
    seedCredential(configDir, 'https://example.org', ['https://example.org', 'https://platform.example.org']);

    const payload = new Uint8Array([0x1f, 0x8b, 0x01, 0x02]);
    const visited: string[] = [];
    const fetchImpl = withDiscovery((input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      visited.push(url.href);
      if (url.hostname === 'example.org') {
        return Promise.resolve(new Response(null, {
          status: 308,
          headers: { location: `https://platform.example.org${url.pathname}` },
        }));
      }
      return Promise.resolve(new Response(payload, { status: 200 }));
    });

    const result = await exportSiteCli(root, {
      site: 'my-site',
      target: 'stage',
      dir: configDir,
      env: {},
      fetchImpl,
    });

    expect(visited).toEqual([
      'https://example.org/__mosetta__/sites/my-site/site-export',
      'https://platform.example.org/__mosetta__/sites/my-site/site-export',
    ]);
    expect(result.bytes).toBe(4);
  });

  it('surfaces clear errors for 403, 501, unauthenticated, and missing site', async () => {
    const root = makeTempDir('mosetta-export-err-');
    const configDir = makeTempDir('mosetta-export-err-cfg-');
    const cabinet = 'https://platform.example.org';
    seedCredential(configDir, cabinet, [cabinet]);

    await expect(exportSiteCli(root, { site: null, cabinet, dir: configDir, env: {} }))
      .rejects.toThrow(/provide a site name/);

    const emptyCfg = makeTempDir('mosetta-export-noauth-');
    const discoveryOnlyFetch = withDiscovery(() => Promise.resolve(new Response(null, { status: 404 })));
    await expect(exportSiteCli(root, { site: 'acme', cabinet, dir: emptyCfg, env: {}, fetchImpl: discoveryOnlyFetch }))
      .rejects.toThrow(/not signed in/);

    const forbiddenFetch = withDiscovery(() => Promise.resolve(Response.json(
      { error: { code: 'OWNER_ONLY', message: 'only a site owner may export this site' } },
      { status: 403 },
    )));
    await expect(exportSiteCli(root, { site: 'acme', cabinet, dir: configDir, env: {}, fetchImpl: forbiddenFetch }))
      .rejects.toThrow(/export: 403 OWNER_ONLY — only a site owner may export this site/);

    const notImplementedFetch = withDiscovery(() => Promise.resolve(Response.json(
      { error: { message: 'site export is not enabled on this host' } },
      { status: 501 },
    )));
    await expect(exportSiteCli(root, { site: 'acme', cabinet, dir: configDir, env: {}, fetchImpl: notImplementedFetch }))
      .rejects.toThrow(/export: 501 site export is not enabled on this host/);
  });
});

describe('importSiteCli', () => {
  it('uploads archive bytes with Bearer token and parses restore summary', async () => {
    const root = makeTempDir('mosetta-import-root-');
    const configDir = makeTempDir('mosetta-import-cfg-');
    const cabinet = 'https://platform.example.org';
    seedCredential(configDir, cabinet, [cabinet]);

    const archiveBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55]);
    const archiveFile = path.join(root, 'acme.mosetta-site.tar.gz');
    fs.writeFileSync(archiveFile, archiveBytes);

    let capturedUrl = '';
    let capturedMethod = '';
    let capturedAuth: string | null = null;
    let capturedContentType: string | null = null;
    let capturedBody: Uint8Array | null = null;

    const fetchImpl = withDiscovery(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      capturedUrl = req.url;
      capturedMethod = req.method;
      capturedAuth = req.headers.get('authorization');
      capturedContentType = req.headers.get('content-type');
      capturedBody = new Uint8Array(await req.arrayBuffer());
      return Response.json({
        targetProjectId: 'proj_123',
        sourceSubdomain: 'acme-old',
        contentFilesRestored: 14,
        mediaFilesRestored: 5,
        appDatabaseRestored: true,
      });
    });

    const result = await importSiteCli(root, {
      file: 'acme.mosetta-site.tar.gz',
      site: 'acme-new',
      cabinet,
      dir: configDir,
      env: {},
      fetchImpl,
    });

    expect(capturedUrl).toBe('https://platform.example.org/__mosetta__/sites/acme-new/site-import');
    expect(capturedMethod).toBe('POST');
    expect(capturedAuth).toBe(`Bearer ${validAccessToken}`);
    expect(capturedContentType).toBe('application/gzip');
    expect(capturedBody).toEqual(archiveBytes);

    expect(result).toEqual({
      site: 'acme-new',
      cabinet,
      filePath: archiveFile,
      bytes: archiveBytes.byteLength,
      targetProjectId: 'proj_123',
      sourceSubdomain: 'acme-old',
      contentFilesRestored: 14,
      mediaFilesRestored: 5,
      appDatabaseRestored: true,
      raw: {
        targetProjectId: 'proj_123',
        sourceSubdomain: 'acme-old',
        contentFilesRestored: 14,
        mediaFilesRestored: 5,
        appDatabaseRestored: true,
      },
    });

    expect(importSummaryLines(result)).toEqual([
      `Imported ${archiveFile} (9 B) into site "acme-new" [proj_123] (from "acme-old") on ${cabinet}`,
      'Restored: 14 content file(s), 5 media file(s), app database: yes',
    ]);
  });

  it('fails clearly when archive file is missing or empty without calling fetch', async () => {
    const root = makeTempDir('mosetta-import-invalid-');
    const cabinet = 'https://platform.example.org';
    const neverFetch = vi.fn(() => Promise.reject(new Error('should not call fetch'))) as unknown as typeof fetch;

    await expect(importSiteCli(root, {
      file: 'missing.tar.gz',
      site: 'acme',
      cabinet,
      token: validAccessToken,
      fetchImpl: neverFetch,
    })).rejects.toThrow(/archive file not found/);

    const emptyFile = path.join(root, 'empty.tar.gz');
    fs.writeFileSync(emptyFile, Buffer.alloc(0));
    await expect(importSiteCli(root, {
      file: 'empty.tar.gz',
      site: 'acme',
      cabinet,
      token: validAccessToken,
      fetchImpl: neverFetch,
    })).rejects.toThrow(/archive file is empty/);

    expect(neverFetch).not.toHaveBeenCalled();
  });

  it('surfaces JSON error responses on non-OK import status', async () => {
    const root = makeTempDir('mosetta-import-err-');
    const archiveFile = path.join(root, 'site.tar.gz');
    fs.writeFileSync(archiveFile, new Uint8Array([0x1f, 0x8b, 0x08]));

    const forbiddenFetch = (() => Promise.resolve(Response.json(
      { error: { code: 'OWNER_ONLY', message: 'cannot import into a site you do not own' } },
      { status: 403 },
    ))) as unknown as typeof fetch;

    await expect(importSiteCli(root, {
      file: 'site.tar.gz',
      site: 'other-site',
      cabinet: 'https://platform.example.org',
      token: validAccessToken,
      fetchImpl: forbiddenFetch,
    })).rejects.toThrow(/import: 403 OWNER_ONLY — cannot import into a site you do not own/);
  });
});
