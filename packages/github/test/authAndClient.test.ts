import { AppError } from '@mosetta/core';
import { describe, expect, it } from 'vitest';
import {
  GithubAppAuth,
  GithubClient,
  GithubError,
  appJwt,
  installationRepositories,
  installationToken,
  repositoryFile,
  repositoryTree,
  userInstallations,
  userToken,
} from '../src/github';

const urlOf = (input: RequestInfo | URL): string => (
  typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url
);

async function generatePkcs8KeyPair(): Promise<{ readonly pem: string; readonly publicKey: CryptoKey }> {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  const body = btoa(String.fromCharCode(...der)).replace(/.{64}/g, '$&\n');
  return {
    pem: `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`,
    publicKey: pair.publicKey,
  };
}

function decodeBase64UrlJson(part: string): unknown {
  return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
}

describe('@mosetta/github GithubAppAuth', () => {
  it('signs verifiable RS256 app JWTs with expected claims', async () => {
    const { pem, publicKey } = await generatePkcs8KeyPair();
    const jwt = await GithubAppAuth.signAppJwt({ appId: '42', privateKey: pem }, new Date('2026-11-04T10:00:00Z'));
    const [head, body, sig] = jwt.split('.');

    expect(decodeBase64UrlJson(head)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decodeBase64UrlJson(body)).toEqual({
      iss: '42',
      iat: 1793786340,
      exp: 1793786940,
    });

    const sigBytes = Uint8Array.from(atob(sig.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const verified = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      publicKey,
      sigBytes,
      new TextEncoder().encode(`${head}.${body}`),
    );
    expect(verified).toBe(true);

    const legacyJwt = await appJwt({ appId: '42', privateKey: pem }, new Date('2026-11-04T10:00:00Z'));
    expect(legacyJwt.split('.')).toHaveLength(3);
  });

  it('wraps malformed PEM base64 and invalid DER keys in GithubError with parentError', async () => {
    try {
      await GithubAppAuth.signAppJwt({ appId: '1', privateKey: 'not@@@valid!!!pem' });
      expect.unreachable('expected GithubError');
    } catch (caught) {
      expect(AppError.isAppError<GithubError>(caught, 'GITHUB_INVALID_KEY')).toBe(true);
      expect((caught as GithubError).parentError).toBeInstanceOf(Error);
    }

    try {
      await GithubAppAuth.signAppJwt({ appId: '1', privateKey: btoa('not a pkcs8 key') });
      expect.unreachable('expected GithubError');
    } catch (caught) {
      expect(AppError.isAppError<GithubError>(caught, 'GITHUB_INVALID_KEY')).toBe(true);
      expect((caught as GithubError).parentError).toBeInstanceOf(Error);
    }
  });
});

describe('@mosetta/github GithubClient auth, pagination, retries, and repository reads', () => {
  it('exchanges OAuth codes and surfaces missing access tokens as GITHUB_AUTH_ERROR', async () => {
    const client = new GithubClient({
      fetchImpl: (_input, init) => {
        const body = JSON.parse(init?.body as string) as { code: string };
        if (body.code === 'good') return Promise.resolve(Response.json({ access_token: 'ghu_123' }));
        if (body.code === 'expired') return Promise.resolve(Response.json({ error_description: 'The code passed is incorrect or expired.' }));
        return Promise.resolve(Response.json({}));
      },
    });

    expect(await client.exchangeUserToken({ clientId: 'cid', clientSecret: 'csec', code: 'good' })).toBe('ghu_123');
    expect(await userToken('cid', 'csec', 'good', () => Promise.resolve(Response.json({ access_token: 'ghu_legacy' })))).toBe('ghu_legacy');

    await expect(client.exchangeUserToken({ clientId: 'cid', clientSecret: 'csec', code: 'expired' })).rejects.toSatisfy(
      (err: unknown) => AppError.isAppError<GithubError>(err, 'GITHUB_AUTH_ERROR')
        && err.status === 401
        && err.message.includes('incorrect or expired'),
    );

    await expect(client.exchangeUserToken({ clientId: 'cid', clientSecret: 'csec', code: 'empty' })).rejects.toThrow('no token');
  });

  it('mints installation tokens (scoped and unscoped) and paginates installations and repositories', async () => {
    const { pem } = await generatePkcs8KeyPair();
    const app = { appId: '7', privateKey: pem };
    const tokenBodies: unknown[] = [];

    const fakeFetch: typeof fetch = (input, init) => {
      const url = urlOf(input);
      if (url.endsWith('/app/installations/99/access_tokens')) {
        tokenBodies.push(JSON.parse(init?.body as string));
        return Promise.resolve(Response.json({ token: 'ghs_inst' }));
      }
      if (url === 'https://api.github.com/user/installations?per_page=100') {
        return Promise.resolve(new Response(JSON.stringify({
          installations: [{ id: 1, account: { login: 'alice' } }],
        }), {
          headers: {
            'content-type': 'application/json',
            link: '<https://api.github.com/user/installations?per_page=100&page=2>; rel="next"',
          },
        }));
      }
      if (url === 'https://api.github.com/user/installations?per_page=100&page=2') {
        return Promise.resolve(Response.json({
          installations: [{ id: 2, account: {} }],
        }));
      }
      if (url === 'https://api.github.com/installation/repositories?per_page=100') {
        return Promise.resolve(new Response(JSON.stringify({
          repositories: [{ full_name: 'alice/one', private: false, default_branch: 'main', description: 'First' }],
        }), {
          headers: {
            'content-type': 'application/json',
            link: '<https://api.github.com/installation/repositories?per_page=100&page=2>; rel="next"',
          },
        }));
      }
      if (url === 'https://api.github.com/installation/repositories?per_page=100&page=2') {
        return Promise.resolve(Response.json({
          repositories: [{ full_name: 'alice/two', private: true, default_branch: 'dev', description: null }],
        }));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    const client = new GithubClient({ fetchImpl: fakeFetch });
    expect(await client.createInstallationToken({ app, installationId: 99, repository: 'alice/one' })).toBe('ghs_inst');
    expect(await installationToken(app, 99, fakeFetch)).toBe('ghs_inst');
    expect(tokenBodies).toEqual([
      { repositories: ['one'], permissions: { contents: 'read', metadata: 'read' } },
      { permissions: { contents: 'read', metadata: 'read' } },
    ]);

    expect(await client.listUserInstallations('ghu_tok')).toEqual([
      { id: 1, account: 'alice' },
      { id: 2, account: '' },
    ]);
    expect(await userInstallations('ghu_tok', fakeFetch)).toHaveLength(2);

    const repos = await installationRepositories(app, 99, fakeFetch);
    expect(repos).toEqual([
      { fullName: 'alice/one', installationId: 99, private: false, defaultBranch: 'main', description: 'First' },
      { fullName: 'alice/two', installationId: 99, private: true, defaultBranch: 'dev', description: null },
    ]);

    const capped = new GithubClient({ fetchImpl: fakeFetch, maxPages: 1 });
    expect(await capped.listUserInstallations('ghu_tok')).toEqual([{ id: 1, account: 'alice' }]);
  });

  it('retries transient 5xx/429 and network failures when configured, but never retries 404', async () => {
    let transientCalls = 0;
    const flakyClient = new GithubClient({
      maxRetries: 2,
      retryDelayMs: 0,
      fetchImpl: () => {
        transientCalls += 1;
        if (transientCalls === 1) return Promise.resolve(new Response('bad gateway', { status: 502 }));
        if (transientCalls === 2) return Promise.reject(new Error('ETIMEDOUT'));
        return Promise.resolve(Response.json({ installations: [{ id: 10, account: { login: 'ok' } }] }));
      },
    });
    expect(await flakyClient.listUserInstallations('tok')).toEqual([{ id: 10, account: 'ok' }]);
    expect(transientCalls).toBe(3);

    let notFoundCalls = 0;
    const client404 = new GithubClient({
      maxRetries: 3,
      retryDelayMs: 0,
      fetchImpl: () => {
        notFoundCalls += 1;
        return Promise.resolve(new Response('missing', { status: 404 }));
      },
    });
    await expect(client404.listUserInstallations('tok')).rejects.toSatisfy(
      (err: unknown) => AppError.isAppError<GithubError>(err, 'GITHUB_API_ERROR') && err.status === 404 && !err.retryable,
    );
    expect(notFoundCalls).toBe(1);

    const netCause = new Error('ECONNREFUSED');
    let netCalls = 0;
    const alwaysDown = new GithubClient({
      maxRetries: 1,
      retryDelayMs: 0,
      fetchImpl: () => {
        netCalls += 1;
        return Promise.reject(netCause);
      },
    });
    try {
      await alwaysDown.listUserInstallations('tok');
      expect.unreachable('expected GithubError');
    } catch (caught) {
      expect(AppError.isAppError<GithubError>(caught, 'GITHUB_NETWORK_ERROR')).toBe(true);
      expect((caught as GithubError).parentError).toBe(netCause);
      expect((caught as GithubError).retryable).toBe(true);
      expect(netCalls).toBe(2);
    }
  });

  it('filters repository trees and reads/truncates repository files', async () => {
    const fakeFetch: typeof fetch = (input, init) => {
      const url = urlOf(input);
      if (url.endsWith('/repos/acme/site')) return Promise.resolve(Response.json({ default_branch: 'main' }));
      if (url.includes('/git/trees/main')) {
        return Promise.resolve(Response.json({
          tree: [
            { path: 'src/index.ts', type: 'blob' },
            { path: 'node_modules/pkg/index.js', type: 'blob' },
            { path: 'dist/out.js', type: 'blob' },
            { path: '.git/HEAD', type: 'blob' },
            { path: 'src', type: 'tree' },
          ],
          truncated: false,
        }));
      }
      if (url.endsWith('/repos/acme/site/contents/src/hello%20world.ts')) {
        expect(new Headers(init?.headers).get('accept')).toBe('application/vnd.github.raw');
        return Promise.resolve(new Response('export const greeting = "hi";'));
      }
      if (url.endsWith('/repos/acme/site/contents/huge.txt')) {
        return Promise.resolve(new Response('a'.repeat(200_050)));
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    };

    expect(await repositoryTree('tok', 'acme/site', fakeFetch)).toEqual({ paths: ['src/index.ts'], truncated: false });
    await expect(repositoryTree('tok', '../bad', fakeFetch)).rejects.toBeInstanceOf(GithubError);

    expect(await repositoryFile('tok', 'acme/site', 'src/hello world.ts', fakeFetch)).toBe('export const greeting = "hi";');
    const huge = await new GithubClient({ fetchImpl: fakeFetch }).getRepositoryFile({
      token: 'tok',
      fullName: 'acme/site',
      path: 'huge.txt',
    });
    expect(huge).toContain('… (50 more characters cut)');

    await expect(repositoryFile('tok', 'acme/site', 'missing.ts', fakeFetch)).rejects.toSatisfy(
      (err: unknown) => AppError.isAppError<GithubError>(err, 'GITHUB_API_ERROR') && err.status === 404,
    );
    await expect(repositoryFile('tok', 'bad-repo', 'a.ts', fakeFetch)).rejects.toBeInstanceOf(GithubError);
  });
});
