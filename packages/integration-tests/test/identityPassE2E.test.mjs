import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessKeyRepository, AccessPassPolicy, AccessPassVerifier } from '../../identity/src/identity.ts';
import { NodeWorkerLoader } from '../../dev-runtime/src/dev-runtime.ts';
import { serveWebFetch } from './harness/nodeRunner.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const source = `import { AccessKeyRepository, AccessPassIssuer, AccessPassPolicy, AccessPassVerifier, IdentityError }
from ${JSON.stringify(path.join(root, 'packages/identity/src/identity.ts'))};
let identity;
async function initialized() {
  if (identity) return identity;
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const keys = new AccessKeyRepository({ keys: [{ ...jwk, kid: 'worker-test' }] }, 'worker-test');
  const policy = new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' });
  identity = { keys, issuer: new AccessPassIssuer(policy, keys), verifier: new AccessPassVerifier(policy, new AccessKeyRepository(keys.jwks())) };
  return identity;
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
    try {
      const ready = await initialized();
      if (url.pathname === '/keys') return Response.json(ready.keys.jwks());
      if (url.pathname === '/issue') return Response.json({ token: await ready.issuer.issue({
        personId: 'alice', sessionId: 'worker-session', kind: 'session', sessionExpiresAt: Math.floor(Date.now()/1000) + 30*86400,
      }) });
      if (url.pathname === '/verify') return Response.json(await ready.verifier.verify((await request.json()).token));
      return new Response(null, { status: 404 });
    } catch (error) {
      if (error instanceof IdentityError) return Response.json({ code: error.code, message: error.message }, { status: error.status });
      throw error;
    }
  }
};`;

describe('identity passes across Web Crypto isolates', () => {
  let origin = '';
  let loader = null;
  let server = null;
  beforeAll(async () => {
    const { outputFiles } = await esbuild.build({ stdin: { contents: source, resolveDir: root, sourcefile: 'identity-worker.ts', loader: 'ts' },
      bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent' });
    loader = new NodeWorkerLoader({ limits: { maxCpuMs: 5_000 } });
    const entry = loader.get('identity-pass-worker', () => ({
      mainModule: 'index.js',
      modules: { 'index.js': outputFiles[0].text },
    })).getEntrypoint();
    server = await serveWebFetch((request) => entry.fetch(request));
    origin = server.origin;
  }, 120_000);
  afterAll(async () => {
    await server?.close();
    await loader?.dispose();
  });

  it('verifies an isolate-issued pass in Node using only its public JWKS', async () => {
    const { token } = await (await fetch(`${origin}/issue`)).json();
    const jwks = await (await fetch(`${origin}/keys`)).json();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0]).not.toHaveProperty('d');
    const verifier = new AccessPassVerifier(new AccessPassPolicy({ issuer: 'https://identity.test', audience: 'mosetta:test' }), new AccessKeyRepository(jwks));
    expect(await verifier.verify(token)).toMatchObject({ personId: 'alice', sessionId: 'worker-session', kind: 'session' });
    const response = await fetch(`${origin}/verify`, { method: 'POST', body: JSON.stringify({ token }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ personId: 'alice', audience: 'mosetta:test' });
  });

  it('rejects a changed payload in workerd without returning any token material', async () => {
    const { token } = await (await fetch(`${origin}/issue`)).json();
    const parts = token.split('.');
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    parts[1] = Buffer.from(JSON.stringify({ ...payload, sub: 'bob' })).toString('base64url');
    const response = await fetch(`${origin}/verify`, { method: 'POST', body: JSON.stringify({ token: parts.join('.') }) });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'INVALID_PASS', message: 'The access pass is invalid or expired' });
  });
});
