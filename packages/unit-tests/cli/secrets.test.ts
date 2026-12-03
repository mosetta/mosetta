// `mosetta secret`: a site's secrets and settings from the command line — the value from standard
// input alone, the call through the installation's front door on to the cabinet, which takes it to
// the site's own host for the token's holder; the scope the site's own code or one tile of it.
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { credentialPath, writeCredential } from '../../cli/src/oauthCredentials.mjs';
import { describe, expect, it } from 'vitest';
import { secretArgsOf, secretCommand, secretLinesOf, valueFromStdin } from '../../cli/src/secrets.mjs';

interface IHeld { scope?: string; name?: string; secret?: boolean; value?: string }
interface IAsked { url: string; method: string; authorization: string | null; body: IHeld | null }

const currentPass = Buffer.from(JSON.stringify({ typ: 'mosetta-access+jwt', alg: 'ES256' })).toString('base64url') + '.'
  + Buffer.from(JSON.stringify({ v: 1, kind: 'program', iss: 'https://root.example.org', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url') + '.signature';

function withDiscovery(handler: typeof fetch): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return Promise.resolve(Response.json({ resource: 'https://example.org/mcp', authorization_servers: ['https://root.example.org'] }));
    if (url.pathname === '/.well-known/oauth-authorization-server') return Promise.resolve(Response.json({ issuer: 'https://root.example.org',
      token_endpoint: 'https://root.example.org/token', registration_endpoint: 'https://root.example.org/register', device_authorization_endpoint: 'https://root.example.org/device_authorization',
      grant_types_supported: ['urn:ietf:params:oauth:grant-type:device_code'], code_challenge_methods_supported: ['S256'] }));
    return handler(input, init);
  };
}

/** an installation: the front door at example.org sends the cabinet's endpoints on to platform.example.org */
function installation() {
  const asked: IAsked[] = [];
  const held: IHeld[] = [];
  const fetchImpl = ((input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as IHeld : null;
    asked.push({ url: url.href, method: init.method ?? 'GET', authorization: headers.get('authorization'), body });
    if (url.hostname === 'example.org') return Promise.resolve(new Response(null, { status: 308, headers: { location: `https://platform.example.org${url.pathname}` } }));
    if (headers.get('authorization') !== `Bearer ${currentPass}`) return Promise.resolve(new Response(JSON.stringify({ error: { code: 'SIGN_IN_REQUIRED' } }), { status: 401 }));
    // a site the token's holder does not own: its host says so
    if (url.pathname === '/__mosetta__/sites/shared/secrets') return Promise.resolve(Response.json({ error: { code: 'OWNER_ONLY', message: 'only an owner of the project manages its secrets' } }, { status: 403 }));
    if (url.pathname === '/__mosetta__/sites/acme/secrets') {
      if (init.method === 'PUT') held.push({ scope: body?.scope, name: body?.name, secret: body?.secret, ...(body?.secret ? {} : { value: body?.value }) });
      if (init.method === 'DELETE') held.splice(held.findIndex((s) => s.scope === body?.scope && s.name === body?.name), 1);
      return Promise.resolve(Response.json({ secrets: held }));
    }
    return Promise.resolve(new Response('nothing here', { status: 404 }));
  }) as unknown as typeof fetch;
  return { asked, held, fetchImpl: withDiscovery(fetchImpl) };
}


type TWords = { sub: string | null; name: string | null; site?: string; tile?: string; scope?: string; setting?: boolean };
const run = async (fetchImpl: typeof fetch, words: string[], stdin: Readable = Readable.from([]), destinations = ['https://example.org', 'https://platform.example.org']) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-secret-oauth-'));
  try {
    writeCredential(credentialPath(dir, 'https://example.org'), { version: 1, installation: 'https://example.org', issuer: 'https://root.example.org',
      clientId: 'client', state: 'ready', destinations, accessToken: currentPass, refreshToken: 'r'.repeat(43),
      accessExpiresAt: Date.now() + 600_000, sessionExpiresAt: Date.now() + 86400_000 });
    return await secretCommand('/nowhere', {
      ...secretArgsOf(['secret', ...words]) as TWords,
      cabinet: 'https://example.org', fetchImpl: withDiscovery(fetchImpl), env: {}, dir, stdin,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('mosetta secret', () => {
  it('puts a secret read from standard input, through the front door with the token, for the site\'s own code', async () => {
    const { asked, held, fetchImpl } = installation();
    const done = await run(fetchImpl, ['put', 'D1_TOKEN', '--site', 'acme'], Readable.from(['tok-', '123\n']));
    expect(held).toEqual([{ scope: '/acme', name: 'D1_TOKEN', secret: true }]);
    expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual([
      'PUT https://example.org/__mosetta__/sites/acme/secrets',
      'PUT https://platform.example.org/__mosetta__/sites/acme/secrets',
    ]);
    expect(asked.every((a) => a.authorization === `Bearer ${currentPass}`), 'the token goes along').toBe(true);
    expect(asked[1].body?.value, 'the value whole, its line break dropped').toBe('tok-123');
    expect(secretLinesOf(done)).toEqual(['secret D1_TOKEN set for acme at /acme', '/acme  D1_TOKEN  (secret)']);
    await expect(run(fetchImpl, ['list', '--site', 'acme'], Readable.from([]), ['https://example.org'])).rejects.toThrow('pinned destinations');
  });

  it('--tile narrows the scope and --setting keeps the value in the open; list shows, remove takes away', async () => {
    const { held, fetchImpl } = installation();
    await run(fetchImpl, ['put', 'MAIL_FROM', '--site', 'acme', '--tile', 'booking', '--setting'], Readable.from(['hello@acme.test']));
    expect(held).toEqual([{ scope: '/acme/booking', name: 'MAIL_FROM', secret: false, value: 'hello@acme.test' }]);
    expect(secretLinesOf(await run(fetchImpl, ['list', '--site', 'acme']))).toEqual(['/acme/booking  MAIL_FROM  = hello@acme.test']);
    const removed = await run(fetchImpl, ['remove', 'MAIL_FROM', '--site', 'acme', '--scope', '/acme/booking']);
    expect(held).toEqual([]);
    expect(secretLinesOf(removed)).toEqual(['MAIL_FROM removed from acme at /acme/booking', 'acme holds no secrets or settings']);
  });

  it('refuses a terminal for the value, a site that is not the person\'s to set, and a call sent outside the installation', async () => {
    await expect(valueFromStdin({ isTTY: true } as unknown as Readable)).rejects.toThrow(/standard input/);
    await expect(valueFromStdin(Readable.from(['\n']))).rejects.toThrow(/no value/);
    const { fetchImpl } = installation();
    await expect(run(fetchImpl, ['put', 'X', '--site', 'shared'], Readable.from(['v']))).rejects.toThrow(/403 OWNER_ONLY — only an owner/);
    await expect(run(fetchImpl, ['put', 'X', '--site', 'nobody'], Readable.from(['v']))).rejects.toThrow(/404 nothing here/);
    await expect(run(fetchImpl, ['put', '--site', 'acme'])).rejects.toThrow(/needs the NAME/);
    await expect(run(fetchImpl, ['rotate', 'X'])).rejects.toThrow(/put <NAME>/);
    const elsewhere = (() => Promise.resolve(new Response(null, { status: 308, headers: { location: 'https://evil.example.net/__mosetta__/sites/acme/secrets' } }))) as unknown as typeof fetch;
    await expect(run(elsewhere, ['list', '--site', 'acme'])).rejects.toThrow(/outside its pinned destinations \(evil.example.net\)/);
    const signedOut = (() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'SIGN_IN_REQUIRED' } }), { status: 401 }))) as unknown as typeof fetch;
    await expect(run(signedOut, ['list', '--site', 'acme'])).rejects.toThrow(/401 SIGN_IN_REQUIRED/);
  });

  it('reads the command\'s words: the verb, the name, the flags — a value flag with its value, --setting and --local alone', () => {
    expect(secretArgsOf(['secret', 'put', 'D1_TOKEN', '--site', 'acme', '--setting', '--root', '/x'])).toEqual({ sub: 'put', name: 'D1_TOKEN', site: 'acme', setting: true, root: '/x' });
    expect(secretArgsOf(['secret', 'put', 'API_KEY', '--local', '--tile', 'hero'])).toEqual({ sub: 'put', name: 'API_KEY', local: true, tile: 'hero' });
    expect(secretArgsOf(['secret', 'list', '--tile', 'booking'])).toEqual({ sub: 'list', name: null, tile: 'booking' });
    expect(secretArgsOf(['secret'])).toEqual({ sub: null, name: null });
  });

  it('manages local dev secrets in .mosetta/secrets.json with 0o600 mode and never leaks values', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-local-secrets-'));
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@acme/shop', version: '0.1.0' }));

      // put default scope (/@acme/shop) from stdin
      const putBrand = await secretCommand(root, {
        sub: 'put',
        name: 'API_KEY',
        local: true,
        stdin: Readable.from(['super-secret-value\n']),
      });
      expect(putBrand).toEqual({
        sub: 'put',
        site: 'local (.mosetta/secrets.json)',
        local: true,
        scope: '/@acme/shop',
        name: 'API_KEY',
        secret: true,
        secrets: [{ scope: '/@acme/shop', name: 'API_KEY', secret: true }],
      });
      const secretsFile = path.join(root, '.mosetta', 'secrets.json');
      expect(fs.statSync(secretsFile).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))).toEqual({
        '/@acme/shop': { API_KEY: 'super-secret-value' },
      });
      expect(secretLinesOf(putBrand).join('\n')).not.toContain('super-secret-value');

      // put with --tile and --scope
      await secretCommand(root, {
        sub: 'put',
        name: 'STRIPE_KEY',
        tile: 'checkout',
        local: true,
        stdin: Readable.from(['sk_live_123\r\n']),
      });
      await secretCommand(root, {
        sub: 'put',
        name: 'GLOBAL_TOKEN',
        scope: '/',
        local: true,
        stdin: Readable.from(['global-val']),
      });

      const listed = await secretCommand(root, { sub: 'list', local: true });
      expect(listed.secrets).toEqual([
        { scope: '/', name: 'GLOBAL_TOKEN', secret: true },
        { scope: '/@acme/shop', name: 'API_KEY', secret: true },
        { scope: '/@acme/shop/checkout', name: 'STRIPE_KEY', secret: true },
      ]);
      const lines = secretLinesOf(listed).join('\n');
      expect(lines).toContain('/@acme/shop/checkout  STRIPE_KEY  (secret)');
      expect(lines).not.toContain('sk_live_123');
      expect(lines).not.toContain('global-val');

      // remove cleans empty scope
      const removed = await secretCommand(root, {
        sub: 'remove',
        name: 'STRIPE_KEY',
        tile: 'checkout',
        local: true,
      });
      expect(removed.secrets).toEqual([
        { scope: '/', name: 'GLOBAL_TOKEN', secret: true },
        { scope: '/@acme/shop', name: 'API_KEY', secret: true },
      ]);
      expect(JSON.parse(fs.readFileSync(secretsFile, 'utf8'))).toEqual({
        '/': { GLOBAL_TOKEN: 'global-val' },
        '/@acme/shop': { API_KEY: 'super-secret-value' },
      });

      // rejects invalid names and TTY stdin
      await expect(secretCommand(root, {
        sub: 'put',
        name: 'bad_name',
        local: true,
        stdin: Readable.from(['v']),
      })).rejects.toThrow(/UPPER_SNAKE_CASE/);
      await expect(secretCommand(root, {
        sub: 'put',
        name: 'OK_NAME',
        local: true,
        stdin: { isTTY: true } as unknown as Readable,
      })).rejects.toThrow(/standard input/);

      // without package name: --tile requires package/site, default scope falls back to /
      const noBrandRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-local-secrets-nobrand-'));
      try {
        await expect(secretCommand(noBrandRoot, {
          sub: 'put',
          name: 'TILE_KEY',
          tile: 'hero',
          local: true,
          stdin: Readable.from(['v']),
        })).rejects.toThrow(/--tile needs package\.json "name"/);
        const rootPut = await secretCommand(noBrandRoot, {
          sub: 'put',
          name: 'ROOT_KEY',
          local: true,
          stdin: Readable.from(['v']),
        });
        expect(rootPut.scope).toBe('/');
      } finally {
        fs.rmSync(noBrandRoot, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
