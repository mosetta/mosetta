// `mosetta secret`: a site's secrets and settings from the command line — the value from standard
// input alone, the call through the installation's front door on to the cabinet's own host with the
// CLI's token, the scope the site's own code or one tile of it.
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { secretArgsOf, secretCommand, secretLinesOf, valueFromStdin } from '../../cli/src/secrets.mjs';

const ACCOUNT = {
  projects: [
    { id: 'p-1', subdomain: 'acme', namespace: 'acme', host: 'acme.example.app', secrets: true },
    { id: 'p-2', subdomain: 'shared', namespace: 'shared', host: 'shared.example.app', secrets: false },
  ],
};

interface IHeld { scope?: string; name?: string; secret?: boolean; value?: string }
interface IAsked { url: string; method: string; authorization: string | null; body: IHeld | null }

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
    if (headers.get('authorization') !== 'Bearer t-1') return Promise.resolve(new Response(JSON.stringify({ error: { code: 'SIGN_IN_REQUIRED' } }), { status: 401 }));
    if (url.pathname === '/__mosetta__/projects') return Promise.resolve(Response.json(ACCOUNT));
    if (url.pathname === '/__mosetta__/projects/p-1/secrets') {
      if (init.method === 'PUT') held.push({ scope: body?.scope, name: body?.name, secret: body?.secret, ...(body?.secret ? {} : { value: body?.value }) });
      if (init.method === 'DELETE') held.splice(held.findIndex((s) => s.scope === body?.scope && s.name === body?.name), 1);
      return Promise.resolve(Response.json({ secrets: held }));
    }
    return Promise.resolve(new Response('nothing here', { status: 404 }));
  }) as unknown as typeof fetch;
  return { asked, held, fetchImpl };
}

const env = { MOSETTA_TOKEN: 't-1' };
type TWords = { sub: string | null; name: string | null; site?: string; tile?: string; scope?: string; setting?: boolean };
const run = (fetchImpl: typeof fetch, words: string[], stdin: Readable = Readable.from([])) => secretCommand('/nowhere', {
  ...secretArgsOf(['secret', ...words]) as TWords,
  cabinet: 'https://example.org',
  fetchImpl,
  env,
  stdin,
});

describe('mosetta secret', () => {
  it('puts a secret read from standard input, through the front door with the token, for the site\'s own code', async () => {
    const { asked, held, fetchImpl } = installation();
    const done = await run(fetchImpl, ['put', 'D1_TOKEN', '--site', 'acme'], Readable.from(['tok-', '123\n']));
    expect(held).toEqual([{ scope: '/acme', name: 'D1_TOKEN', secret: true }]);
    expect(asked.map((a) => `${a.method} ${a.url}`)).toEqual([
      'GET https://example.org/__mosetta__/projects',
      'GET https://platform.example.org/__mosetta__/projects',
      'PUT https://example.org/__mosetta__/projects/p-1/secrets',
      'PUT https://platform.example.org/__mosetta__/projects/p-1/secrets',
    ]);
    expect(asked.every((a) => a.authorization === 'Bearer t-1'), 'the token goes along').toBe(true);
    expect(asked[3].body?.value, 'the value whole, its line break dropped').toBe('tok-123');
    expect(secretLinesOf(done)).toEqual(['secret D1_TOKEN set for acme at /acme', '/acme  D1_TOKEN  (secret)']);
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
    await expect(run(fetchImpl, ['put', 'X', '--site', 'shared'], Readable.from(['v']))).rejects.toThrow(/only the owner of shared/);
    await expect(run(fetchImpl, ['put', 'X', '--site', 'nobody'], Readable.from(['v']))).rejects.toThrow(/no site "nobody" of yours .* yours: acme, shared/);
    await expect(run(fetchImpl, ['put', '--site', 'acme'])).rejects.toThrow(/needs the NAME/);
    await expect(run(fetchImpl, ['rotate', 'X'])).rejects.toThrow(/put <NAME>/);
    const elsewhere = (() => Promise.resolve(new Response(null, { status: 308, headers: { location: 'https://evil.example.net/__mosetta__/projects' } }))) as unknown as typeof fetch;
    await expect(run(elsewhere, ['list', '--site', 'acme'])).rejects.toThrow(/outside its domain \(evil.example.net\)/);
    const signedOut = (() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'SIGN_IN_REQUIRED' } }), { status: 401 }))) as unknown as typeof fetch;
    await expect(run(signedOut, ['list', '--site', 'acme'])).rejects.toThrow(/401 SIGN_IN_REQUIRED/);
  });

  it('reads the command\'s words: the verb, the name, the flags — a value flag with its value, --setting alone', () => {
    expect(secretArgsOf(['secret', 'put', 'D1_TOKEN', '--site', 'acme', '--setting', '--root', '/x'])).toEqual({ sub: 'put', name: 'D1_TOKEN', site: 'acme', setting: true, root: '/x' });
    expect(secretArgsOf(['secret', 'list', '--tile', 'booking'])).toEqual({ sub: 'list', name: null, tile: 'booking' });
    expect(secretArgsOf(['secret'])).toEqual({ sub: null, name: null });
  });
});
