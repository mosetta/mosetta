import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDevSecrets } from '../src/devSecrets';
import { DevTwinCacheStore, sha256DigestOf } from '../src/twin/twinCache';
import { DevTwinError } from '../src/twin/twinErrors';
import { assertReadOnlyRemoteRequest, createReadOnlyRemoteFetch } from '../src/twin/twinReadOnlyGuard';
import { createRemotePaletteDatabase } from '../src/twin/twinRemoteDatabase';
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

describe('Read-only remote guard & remote palette database (PM-0133)', () => {
  it('permits GET/HEAD, capabilities downscope, read-only DB queries, and read-only MCP calls, while blocking writes and secret routes', async () => {
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/capabilities'))).resolves.toBeUndefined();
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/capabilities/downscope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities: ['content.read', 'database.read'] }),
    }))).resolves.toBeUndefined();
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/capabilities/database/cart/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT id, name FROM items' }),
    }))).resolves.toBeUndefined();
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/capabilities/database/cart/query', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'INSERT INTO items VALUES (1)' }),
    }))).rejects.toMatchObject({ code: 'TWIN_WRITE_BLOCKED' });
    await expect(assertReadOnlyRemoteRequest(new Request('https://demo.mosetta.link/__mosetta__/capabilities/database/cart/migrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ migrations: [] }),
    }))).rejects.toMatchObject({ code: 'TWIN_WRITE_BLOCKED' });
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

  it('enforces read-only guard on remote palette IDatabase by default and permits writes with remoteWrite: true', async () => {
    const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request && !init ? input : new Request(input, init);
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k] = v;
      });
      sent.push({ url: req.url, headers, body: await req.json() });
      if (req.url.endsWith('/migrate')) return Response.json({ applied: ['001_init'] });
      if (req.url.endsWith('/batch')) return Response.json({ results: [] });
      return Response.json({ columns: ['count'], rows: [[7]], changes: 0, lastRowId: 0, rowsRead: 1, rowsWritten: 0 });
    };
    const auth = {
      siteOrigin: 'https://shop.mosetta.link',
      subdomain: 'shop',
      token: 'cli-host-secret-token',
      allowedTokenOrigins: new Set(['https://shop.mosetta.link']),
      remoteWrite: false,
    };

    const roDb = createRemotePaletteDatabase({ palette: '@my-shop/cart', auth, fetchImpl: mockFetch, remoteWrite: false });
    const res = await roDb.query('SELECT COUNT(*) AS count FROM cart_items', []);
    expect(res.rows).toEqual([[7]]);
    expect(sent[0].url).toBe('https://shop.mosetta.link/__mosetta__/capabilities/database/%40my-shop%2Fcart/query');
    expect(sent[0].headers['x-mosetta-capabilities-mode']).toBe('read-only');
    expect(sent[0].headers.authorization).toBe('Bearer cli-host-secret-token');

    await expect(roDb.query('INSERT INTO cart_items VALUES (1)', [])).rejects.toThrow(/--remote-write.*--local-db/i);
    await expect(roDb.batch([{ sql: 'DELETE FROM cart_items', params: [] }])).rejects.toThrow(/--remote-write.*--local-db/i);
    await expect(roDb.migrate([{ name: '001_init', sql: 'CREATE TABLE x(id INT)' }])).rejects.toThrow(/--remote-write.*--local-db/i);
    expect(sent).toHaveLength(1);

    const rwDb = createRemotePaletteDatabase({
      palette: '@my-shop/cart',
      auth: { ...auth, remoteWrite: true },
      fetchImpl: mockFetch,
      remoteWrite: true,
    });
    await rwDb.query('INSERT INTO cart_items VALUES (1)', []);
    expect(await rwDb.migrate([{ name: '001_init', sql: 'CREATE TABLE x(id INT)' }])).toEqual(['001_init']);
    expect(sent).toHaveLength(3);
    expect(sent[1].headers['x-mosetta-capabilities-mode']).toBeUndefined();
    expect(sent[2].url).toBe('https://shop.mosetta.link/__mosetta__/capabilities/database/%40my-shop%2Fcart/migrate');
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
