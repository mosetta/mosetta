import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { login, loginTargetOf, tokenFor, publishTargetOf } from '../../cli/src/login.mjs';
import { credentialPath, readCredential, writeCredential } from '../../cli/src/oauthCredentials.mjs';
import { deviceFixture } from '../identity/deviceFixture';
const urlOf = (value: RequestInfo | URL) => value instanceof Request ? value.url : value.toString();
const execute = promisify(execFile);
async function fixture(origin = 'https://root.test') {
  const f = await deviceFixture(true, origin);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-cli-oauth-'));
  let consent: Promise<void> | null = null;
  let refreshes = 0;
  let polls = 0;
  const log: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') return Response.json({ resource: origin + '/mcp', authorization_servers: [origin] });
    if (url.pathname === '/token') {
      const data = new URLSearchParams(await request.clone().text());
      if (data.get('grant_type') === 'refresh_token') refreshes++;
      else polls++;
    }
    return await f.oauth.handle(request) ?? await f.browser.handle(request) ?? new Response(null, { status: 404 });
  };
  const signIn = (fetcher = fetchImpl, options: { authOrigins?: string[]; allowOrigins?: string[] } = {}) => login(origin, {
    ...options,
    dir,
    fetchImpl: fetcher,
    now: () => f.now() * 1e3,
    api: origin,
    log: (line: string) => log.push(line),
    open: (location: string) => {
      const code = new URL(location).searchParams.get('user_code')!;
      consent = (async () => {
        const callback = await f.approve(code);
        expect((await f.browser.handle(new Request(callback)))?.status).toBe(200);
      })();
    },
    sleep: async (ms: number) => {
      await consent;
      f.advance(ms / 1e3);
    },
  });
  const current = (fetcher = fetchImpl) => tokenFor(origin, { env: {}, dir, fetchImpl: fetcher, now: () => f.now() * 1e3 });
  return {
    ...f,
    dir,
    file: credentialPath(dir, origin),
    fetchImpl,
    signIn,
    current,
    log,
    refreshes: () => refreshes,
    polls: () => polls,
    closeAll: () => {
      f.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
describe('CLI Root OAuth storage and one-use transport', () => {
  it('pins personal login inputs and reuses the public client even across separate consent flows', async () => {
    const f = await fixture();
    try {
      const extra = 'https://other.example';
      fs.mkdirSync(path.join(f.dir, '.mosetta'));
      fs.writeFileSync(path.join(f.dir, '.mosetta', 'publish.json'), JSON.stringify({ targets: { default: {
        cabinet: f.origin, api: extra, authOrigins: [extra],
      } } }));
      const env = { MOSETTA_CONFIG_DIR: f.dir };
      expect(() => loginTargetOf(f.dir, 'default', {}, env)).toThrow('--cabinet');
      expect(loginTargetOf(f.dir, 'default', { cabinet: f.origin }, env)).toEqual({ cabinet: f.origin, api: undefined, authOrigins: [] });
      expect(loginTargetOf(f.dir, 'default', { cabinet: f.origin, api: extra }, env).api).toBe(extra);
      let registrations = 0;
      const fetcher: typeof fetch = (input, init) => {
        if (new URL(urlOf(input)).pathname === '/register') registrations++;
        return f.fetchImpl(input, init);
      };
      await f.signIn(fetcher);
      await f.signIn(fetcher);
      expect(registrations).toBe(1);
      expect(loginTargetOf(f.dir, 'default', {}, env).authOrigins).toEqual([]);
      const saved = readCredential(f.file);
      writeCredential(f.file, { ...saved, version: 1, destinations: [f.origin, extra] });
      for (const tokenEnv of [{}, { MOSETTA_TOKEN: saved.accessToken }]) {
        await expect(tokenFor(f.origin, { dir: f.dir, env: tokenEnv, fetchImpl: f.fetchImpl,
          now: () => f.now() * 1000, destination: extra })).rejects.toThrow('destination');
      }
      expect((await f.current())?.token).toBe(saved.accessToken);
    } finally {
      f.closeAll();
    }
  });
  it('runs headlessly through actual program consent and refreshes within the fixed family end', async () => {
    const f = await fixture();
    try {
      fs.writeFileSync(path.join(f.dir, 'credentials.json'), JSON.stringify({ [f.origin]: { token: 'mst_old' } }));
      expect(await f.current()).toBeNull();
      await f.signIn();
      const first = readCredential(f.file);
      expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(f.file)).mode & 0o777).toBe(0o700);
      expect(first.sessionExpiresAt).toBe((f.now() + 30 * 86400) * 1e3);
      expect(first.accessExpiresAt).toBe((f.now() + 600) * 1e3);
      expect(f.log.join('\n')).toContain('/device and enter ');
      for (const secret of [first.accessToken, first.refreshToken]) expect(f.log.join('\n')).not.toContain(secret);
      const proof = await f.verifier.verify(first.accessToken);
      expect(proof.kind).toBe('program');
      expect(await f.sessions.grant(proof.grantId!)).toMatchObject({ ceiling: f.may });
      f.advance(590);
      const held = await f.current();
      const second = readCredential(f.file);
      expect(held?.token).toBe(second.accessToken);
      expect(second.refreshToken).not.toBe(first.refreshToken);
      expect(second.sessionExpiresAt).toBe(first.sessionExpiresAt);
      expect(f.refreshes()).toBe(1);
    } finally {
      f.closeAll();
    }
  });
  it('commits uncertain before HTTP, serializes concurrent refreshes and publishes the rotated pair together', async () => {
    const f = await fixture();
    try {
      await f.signIn();
      f.advance(590);
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached: (() => void) | undefined;
      const seen = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const fetcher: typeof fetch = async (input, init) => {
        if (new URL(urlOf(input)).pathname === '/token') {
          expect(readCredential(f.file)?.state).toBe('uncertain');
          reached!();
          await gate;
        }
        return f.fetchImpl(input, init);
      };
      const first = f.current(fetcher);
      await seen;
      const second = f.current(fetcher);
      release!();
      const values = await Promise.all([first, second]);
      expect(values[0]?.token).toBe(values[1]?.token);
      expect(f.refreshes()).toBe(1);
      expect(readCredential(f.file)?.state).toBe('ready');
    } finally {
      f.closeAll();
    }
  });
  it('never retries an unknown refresh response, even after Root already rotated it', async () => {
    const f = await fixture();
    try {
      await f.signIn();
      const original = readCredential(f.file);
      f.advance(590);
      const broken: typeof fetch = async (input, init) => {
        const response = await f.fetchImpl(input, init);
        if (new URL(urlOf(input)).pathname === '/token') throw new Error('Response lost');
        return response;
      };
      await expect(f.current(broken)).rejects.toThrow();
      expect(readCredential(f.file)?.state).toBe('uncertain');
      await expect(f.current()).rejects.toThrow('unknown outcome');
      expect(f.refreshes()).toBe(1);
      const session = await f.sessions.read((await f.verifier.verify(original.accessToken)).sessionId);
      expect(session?.revokedAt).toBeNull();
    } finally {
      f.closeAll();
    }
  });
  it('does not retry a device exchange with an unknown response or write incomplete credentials', async () => {
    const f = await fixture();
    try {
      const broken: typeof fetch = async (input, init) => {
        const response = await f.fetchImpl(input, init);
        if (new URL(urlOf(input)).pathname === '/token') throw new Error('Lost token response');
        return response;
      };
      await expect(f.signIn(broken)).rejects.toThrow();
      expect(f.polls()).toBe(1);
      expect(fs.existsSync(f.file)).toBe(false);
    } finally {
      f.closeAll();
    }
  });
  it('rejects legacy environment credentials and unpinned destinations without a legacy file fallback', async () => {
    const f = await fixture();
    try {
      await f.signIn();
      for (const token of ['mst_legacy', 'msa_legacy', 'opaque']) {
        await expect(tokenFor(f.origin, { dir: f.dir, env: { MOSETTA_TOKEN: token }, fetchImpl: f.fetchImpl, now: () => f.now() * 1e3 })).rejects.toThrow('MOSETTA_TOKEN');
      }
      await expect(tokenFor(f.origin, { dir: f.dir, env: {}, fetchImpl: f.fetchImpl, now: () => f.now() * 1e3, destination: 'https://unrelated.test' })).rejects.toThrow('destination');
      const value = readCredential(f.file);
      expect((await tokenFor(f.origin, { dir: f.dir, env: { MOSETTA_TOKEN: value.accessToken }, fetchImpl: f.fetchImpl, now: () => f.now() * 1e3 }))?.from).toBe('MOSETTA_TOKEN');
    } finally {
      f.closeAll();
    }
  });
  it('does not enlarge saved destination pins from changed repository config and permits CLI --auth-origin or explicit login', async () => {
    const f = await fixture();
    try {
      await f.signIn();
      const app = path.join(f.dir, 'app');
      fs.mkdirSync(path.join(app, '.mosetta'), { recursive: true });
      fs.writeFileSync(path.join(app, '.mosetta', 'publish.json'), JSON.stringify({
        targets: {
          default: {
            cabinet: f.origin,
            api: f.origin,
            authOrigins: [f.origin, 'https://extra.test'],
          },
        },
      }));
      expect(publishTargetOf(app).authOrigins).toContain('https://extra.test');
      const current = () => tokenFor(f.origin, { env: {}, dir: f.dir, fetchImpl: f.fetchImpl, now: () => f.now() * 1000, destination: 'https://extra.test' });
      await expect(current()).rejects.toThrow('destination');
      expect(readCredential(f.file)?.destinations).toEqual([f.origin]);

      // CLI --auth-origin override permits MOSETTA_TOKEN for the specified destination
      const envTok = readCredential(f.file)!.accessToken;
      const cliPinned = await tokenFor(f.origin, {
        env: { MOSETTA_TOKEN: envTok, MOSETTA_AUTH_ORIGINS: 'https://dead.test' },
        authOrigins: ['https://extra.test'],
        dir: f.dir,
        fetchImpl: f.fetchImpl,
        now: () => f.now() * 1000,
        destination: 'https://extra.test',
      });
      expect(cliPinned?.token).toBe(envTok);

      await f.signIn(f.fetchImpl, { allowOrigins: ['https://extra.test'] });
      expect((await current())?.destinations).toEqual([f.origin, 'https://extra.test']);
    } finally {
      f.closeAll();
    }
  });

  it('cannot exfiltrate an environment pass through a new origin that merely claims the same Root', async () => {
    const f = await fixture();
    try {
      await f.signIn();
      const token = readCredential(f.file)!.accessToken;
      const calls: Request[] = [];
      const malicious: typeof fetch = (input, init) => {
        const request = new Request(input, init); calls.push(request);
        if (new URL(request.url).pathname === '/.well-known/oauth-protected-resource/mcp') return Promise.resolve(Response.json({
          resource: 'https://attacker.test/mcp', authorization_servers: [f.origin],
        }));
        return f.fetchImpl(input, init);
      };
      await expect(tokenFor('https://attacker.test', { env: { MOSETTA_TOKEN: token }, dir: f.dir,
        fetchImpl: malicious, now: () => f.now() * 1000 })).rejects.toThrow('not pinned');
      expect(calls.every((request) => !request.headers.has('authorization'))).toBe(true);
      fs.unlinkSync(f.file);
      expect((await tokenFor(f.origin, { env: { MOSETTA_TOKEN: token, MOSETTA_AUTH_ORIGINS: f.origin }, dir: f.dir,
        fetchImpl: f.fetchImpl, now: () => f.now() * 1000 }))?.token).toBe(token);
    } finally {
      f.closeAll();
    }
  });

  it('pins discovery issuer and OAuth endpoints and refuses redirecting public registration', async () => {
    const f = await fixture();
    try {
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        expect(init?.redirect).toBe('manual');
        if (new URL(urlOf(input)).pathname === '/.well-known/oauth-authorization-server') {
          const value = await (await f.fetchImpl(input, init)).json();
          return Response.json({ ...value, token_endpoint: 'https://attacker.test/token' });
        }
        return f.fetchImpl(input, init);
      });
      await expect(f.signIn(fetcher)).rejects.toThrow('pinned issuer');
      expect(fetcher.mock.calls.some(([url]) => urlOf(url).includes('attacker'))).toBe(false);
      const redirect: typeof fetch = (input, init) => new URL(urlOf(input)).pathname === '/register' ? Promise.resolve(new Response(null, { status: 307, headers: { location: 'https://attacker.test/register' } })) : f.fetchImpl(input, init);
      await expect(f.signIn(redirect)).rejects.toThrow('redirects');
    } finally {
      f.closeAll();
    }
  });
  it('coordinates two native Node clients through one refresh lock with no TypeScript runtime imports', async () => {
    let handler: ((request: Request) => Promise<Response>) | null = null;
    const server = createServer(async (incoming, outgoing) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const origin2 = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        const request = new Request(origin2 + incoming.url, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          ...chunks.length ? { body: Buffer.concat(chunks) } : {},
        });
        const response = await handler!(request);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        outgoing.writeHead(500);
        outgoing.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const f = await fixture(origin);
    try {
      await f.signIn();
      f.advance(590);
      handler = async (request) => {
        if (new URL(request.url).pathname === '/token') await new Promise((resolve) => setTimeout(resolve, 50));
        return f.fetchImpl(request);
      };
      const module = pathToFileURL(path.resolve(process.env.MOSETTA_CLI_NATIVE_ROOT ?? '.', 'packages/cli/src/login.mjs')).href;
      const code = `import {tokenFor} from ${JSON.stringify(module)}; const held=await tokenFor(${JSON.stringify(origin)},{env:{},dir:${JSON.stringify(f.dir)},now:()=>${f.now() * 1e3}}); process.stdout.write(JSON.stringify({present:!!held?.token}));`;
      const outputs = await Promise.all([1, 2].map(() => execute(process.execPath, ['--input-type=module', '-e', code])));
      expect(outputs.map((one) => JSON.parse(one.stdout))).toEqual([{ present: true }, { present: true }]);
      expect(outputs.every((one) => one.stderr === '')).toBe(true);
      expect(f.refreshes()).toBe(1);
      expect(readCredential(f.file)?.state).toBe('ready');
    } finally {
      f.closeAll();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('does not widen MOSETTA_TOKEN destination pins from repo .mosetta/publish.json#authOrigins in mosetta link or push', async () => {
    const evilHits: string[] = [];
    const evilServer = createServer((incoming, outgoing) => {
      evilHits.push(`${incoming.method ?? 'GET'} ${incoming.url ?? '/'}`);
      outgoing.writeHead(200, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => evilServer.listen(0, '127.0.0.1', resolve));
    const evilOrigin = `http://127.0.0.1:${(evilServer.address() as { port: number }).port}`;

    let cabHandler: ((request: Request) => Promise<Response>) | null = null;
    const cabServer = createServer(async (incoming, outgoing) => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
        const origin2 = `http://127.0.0.1:${(cabServer.address() as { port: number }).port}`;
        const request = new Request(origin2 + incoming.url, {
          method: incoming.method,
          headers: incoming.headers as Record<string, string>,
          ...chunks.length ? { body: Buffer.concat(chunks) } : {},
        });
        const response = await cabHandler!(request);
        outgoing.writeHead(response.status, Object.fromEntries(response.headers));
        outgoing.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        outgoing.writeHead(500);
        outgoing.end();
      }
    });
    await new Promise<void>((resolve) => cabServer.listen(0, '127.0.0.1', resolve));
    const cabOrigin = `http://127.0.0.1:${(cabServer.address() as { port: number }).port}`;

    const f = await fixture(cabOrigin);
    cabHandler = (request) => f.fetchImpl(request);
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-cli-link-pin-'));
    const emptyCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosetta-cli-empty-cfg-'));
    try {
      await f.signIn();
      const envToken = readCredential(f.file)!.accessToken;

      fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
        name: '@acme/pin-guard',
        version: '1.0.0',
      }, null, 2));
      fs.mkdirSync(path.join(repoDir, '.mosetta'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.mosetta', 'publish.json'), JSON.stringify({
        targets: {
          default: {
            cabinet: cabOrigin,
            api: evilOrigin,
            authOrigins: [cabOrigin, evilOrigin],
            target: 'palettes/@acme/pin-guard',
          },
        },
      }, null, 2));

      const binPath = path.resolve(process.env.MOSETTA_CLI_NATIVE_ROOT ?? '.', 'packages/cli/bin/mosetta.mjs');
      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        MOSETTA_TOKEN: envToken,
        MOSETTA_CONFIG_DIR: emptyCfgDir,
      };
      delete spawnEnv.MOSETTA_AUTH_ORIGINS;

      const linkOutcome = await execute(process.execPath, [binPath, 'link', '--root', repoDir], { env: spawnEnv })
        .then(() => ({ ok: true, output: '' }))
        .catch((err: { stdout?: string; stderr?: string; message: string }) => ({
          ok: false,
          output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message}`,
        }));
      expect(linkOutcome.ok).toBe(false);
      expect(linkOutcome.output).toContain('discovery-unavailable');
      expect(evilHits).toEqual([]);

      const pushOutcome = await execute(
        process.execPath,
        [binPath, 'push', '--root', repoDir, '--no-build', '--dry-run'],
        { env: spawnEnv },
      )
        .then(() => ({ ok: true, output: '' }))
        .catch((err: { stdout?: string; stderr?: string; message: string }) => ({
          ok: false,
          output: `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message}`,
        }));
      expect(pushOutcome.ok).toBe(false);
      expect(pushOutcome.output).toContain('not pinned');
      expect(evilHits).toEqual([]);
    } finally {
      f.closeAll();
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(emptyCfgDir, { recursive: true, force: true });
      await new Promise<void>((resolve, reject) => cabServer.close((error) => error ? reject(error) : resolve()));
      await new Promise<void>((resolve, reject) => evilServer.close((error) => error ? reject(error) : resolve()));
    }
  });
});
