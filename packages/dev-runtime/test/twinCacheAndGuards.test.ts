import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDevSecrets } from '../src/devSecrets';
import { DevTwinCacheStore, sha256DigestOf } from '../src/twin/twinCache';
import { DevTwinError } from '../src/twin/twinErrors';
import { assertReadOnlyRemoteRequest, createReadOnlyRemoteFetch } from '../src/twin/twinReadOnlyGuard';
import { diagnoseTwinSecrets, formatMissingSecretHints, parseDotEnv } from '../src/twin/twinSecrets';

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

describe('DevTwinCacheStore SHA-256 immutability and verification', () => {
  it('stores blobs by SHA-256, verifies SRI on write, and detects corruption on read', () => {
    const cacheDir = makeTempDir('twin-cache-');
    const cache = new DevTwinCacheStore(cacheDir);
    const payload = new TextEncoder().encode('export default function Tile() { return "hi"; }');
    const expected = sha256DigestOf(payload);

    const stored = cache.putBlob(payload, expected.sri);
    expect(stored.sha256).toBe(expected.sha256);
    expect(stored.sri).toBe(expected.sri);
    expect(cache.hasBlob(stored.sha256)).toBe(true);
    expect(new TextDecoder().decode(cache.readBlob(stored.sha256)!)).toContain('Tile');

    // Wrong SRI must fail closed before writing
    expect(() => cache.putBlob(payload, 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')).toThrow(DevTwinError);

    // Tampered disk blob must fail verification on read
    fs.writeFileSync(cache.blobPath(stored.sha256), 'tampered bytes');
    expect(() => cache.readBlob(stored.sha256, true)).toThrow(DevTwinError);
  });

  it('persists palette releases, site snapshots, and media blobs for offline restarts', () => {
    const cache = new DevTwinCacheStore(makeTempDir('twin-cache-meta-'));
    const jsBytes = new TextEncoder().encode('export const x = 1;');
    const stored = cache.putBlob(jsBytes);
    const release = {
      format: 1 as const,
      palette: '@mosetta/ui-kit-react',
      version: '0.0.15',
      source: 'ui-kit',
      sourceUrl: 'https://code.mosetta.link/projects/ui-kit/',
      integrity: stored.sri,
      cachedAt: '2026-12-25T00:00:00.000Z',
      hasPrivateCode: false,
      hasSitePages: false,
      files: {
        'public/index.json': { key: 'public/index.json', ...stored, contentType: 'application/json' },
      },
    };
    cache.putRelease(release);
    expect(cache.hasCompleteRelease(release.palette, release.version, release.integrity)).toBe(true);
    expect(cache.getLatestRelease(release.palette, release.sourceUrl)?.version).toBe('0.0.15');

    const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    cache.putMedia(
      'https://demo.mosetta.link',
      { resourceId: '11111111-1111-1111-1111-111111111111', incarnation: '22222222-2222-2222-2222-222222222222' },
      { contentType: 'image/png', isPublic: false, scopeId: 'common', bytes: imgBytes },
    );
    const hit = cache.getMedia('https://demo.mosetta.link', {
      resourceId: '11111111-1111-1111-1111-111111111111',
      incarnation: '22222222-2222-2222-2222-222222222222',
    });
    expect(hit?.isPublic).toBe(false);
    expect(hit?.bytes).toEqual(imgBytes);
  });
});

describe('Read-only remote guard (createReadOnlyRemoteFetch)', () => {
  it('permits GET/HEAD and read-only MCP calls, and blocks writes, mutating MCP tools, and secret routes', async () => {
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/dev-twin'))).resolves.toBeUndefined();
    await expect(assertReadOnlyRemoteRequest(new Request('https://api.mosetta.link/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_pages', arguments: {} } }),
    }))).resolves.toBeUndefined();

    // Mutating HTTP methods blocked
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/content/commands', {
      method: 'POST',
      body: '{}',
    }))).rejects.toMatchObject({ code: 'TWIN_WRITE_BLOCKED' });

    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/foo', { method: 'PUT' }))).rejects.toMatchObject({
      code: 'TWIN_WRITE_BLOCKED',
    });

    // Mutating MCP tools blocked
    await expect(assertReadOnlyRemoteRequest(new Request('https://api.mosetta.link/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_page', arguments: {} } }),
    }))).rejects.toMatchObject({ code: 'TWIN_WRITE_BLOCKED' });

    // Remote secrets endpoints blocked even on GET
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/secrets'))).rejects.toMatchObject({
      code: 'TWIN_WRITE_BLOCKED',
    });
    await expect(assertReadOnlyRemoteRequest(new Request('https://platform.mosetta.link/__mosetta__/sites/demo/secrets'))).rejects.toMatchObject({
      code: 'TWIN_WRITE_BLOCKED',
    });

    let called = false;
    const guarded = createReadOnlyRemoteFetch(() => {
      called = true;
      return Promise.resolve(new Response('ok'));
    });
    await expect(guarded('https://demo.mosetta.link/anything', { method: 'DELETE' })).rejects.toThrow(DevTwinError);
    expect(called).toBe(false);
  });
});

describe('Local secrets (.mosetta/secrets.json + .env.local) and missing secret diagnostics', () => {
  it('resolves secrets from .mosetta/secrets.json first, falls back to .env.local, and reports missing keys without leaking values', async () => {
    const appRoot = makeTempDir('twin-secrets-');
    fs.mkdirSync(path.join(appRoot, '.mosetta'), { recursive: true });
    fs.writeFileSync(path.join(appRoot, '.mosetta', 'secrets.json'), JSON.stringify({
      '/demo': { STRIPE_KEY: 'from-secrets-json' },
    }));
    fs.writeFileSync(path.join(appRoot, '.env.local'), [
      '# comment',
      'STRIPE_KEY=from-env-local',
      'export OPENAI_API_KEY="sk-local-only"',
      'PLAIN_TOKEN=\'abc123\'',
    ].join('\n'));

    expect(parseDotEnv('A=1\nexport B="two"\n# ignore\nbad_key=3')).toEqual({ A: '1', B: 'two' });

    const cap = createDevSecrets(path.join(appRoot, '.mosetta'), { namespace: 'demo', module: 'pay' }, appRoot);
    expect(await cap.get('STRIPE_KEY')).toBe('from-secrets-json');
    expect(await cap.get('OPENAI_API_KEY')).toBe('sk-local-only');
    expect(await cap.get('PLAIN_TOKEN')).toBe('abc123');
    expect(await cap.get('MISSING_KEY')).toBeNull();

    const localFiles = new Map<string, string>([
      ['private/demo@0.0.1/pay/pay.server.js', 'await this.secrets.get("STRIPE_KEY"); await this.secrets.get("MISSING_WEBHOOK_SECRET");'],
    ]);
    const diag = diagnoseTwinSecrets({
      appRoot,
      localPackage: 'demo',
      localFiles,
      remoteDeclaredSecrets: [
        { scope: '/demo', name: 'OPENAI_API_KEY' },
        { scope: '/demo', name: 'REMOTE_ONLY_SECRET' },
      ],
    });
    expect(diag.present).toEqual(['OPENAI_API_KEY', 'STRIPE_KEY']);
    expect(diag.missing.map((m) => m.name)).toEqual(['MISSING_WEBHOOK_SECRET', 'REMOTE_ONLY_SECRET']);

    const hints = formatMissingSecretHints(diag.missing).join('\n');
    expect(hints).toContain('MISSING_WEBHOOK_SECRET');
    expect(hints).toContain('REMOTE_ONLY_SECRET');
    expect(hints).not.toContain('sk-local-only');
    expect(hints).not.toContain('from-secrets-json');
  });
});
