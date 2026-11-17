import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UNIVERSAL_GLUE_SOURCE } from '../../router/src/core/universalGlue.ts';
import { resolveWorkerdBin, writeWorkerdConfig, spawnWorkerd } from '../../cli/src/workerd.mjs';
import { freePort } from './harness/freePort.mjs';

const moduleCode = `let callbacks = 0; export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/callback') {
      callbacks += 1;
      const reply = await env.CALLER_OUTBOUND.fetch(new Request('https://site.test/tools'));
      return Response.json({ callbacks, reply: await reply.json() });
    }
    return Response.json({ person: await env.PERSON.get(), static: env.STATIC });
  }
};`;
const workerCode = `import { WorkerEntrypoint } from 'cloudflare:workers';
export class Person extends WorkerEntrypoint {
  get() { return this.ctx.props.id; }
}
export class BoundCallback extends WorkerEntrypoint {
  #marker = this.ctx.props.marker;
  #pass = this.ctx.props.credential;
  fetch(request) {
    if (request.url !== 'https://site.test/tools' || request.headers.has('authorization') || request.headers.has('cookie')) {
      return new Response(null, { status: 403 });
    }
    // The fixture holds the same caller, credential and floor for both events. Only this
    // private RPC reference changes; a warmed isolate cannot select it by caller metadata.
    if (this.#pass !== 'synthetic-fixed-program-pass') throw new Error('wrong fixture pass');
    return Promise.resolve(Response.json({ marker: this.#marker, person: 'alice', kind: 'program', scope: 'blog' }));
  }
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__mosetta_ping__') return new Response(null, { status: 204 });
    const isolate = env.LOADER.get('one-warm-isolate', () => ({
      compatibilityDate: '2024-11-01', mainModule: 'index.js',
      modules: { 'index.js': ${JSON.stringify(UNIVERSAL_GLUE_SOURCE)}, 'module.js': ${JSON.stringify(moduleCode)} },
      env: { STATIC: 'shared-code' },
    }));
    const options = url.pathname === '/unbound' ? undefined : { props: { bindings: {
      PERSON: ctx.exports.Person({ props: { id: url.searchParams.get('person') } }),
      ...(url.pathname === '/callback' ? { CALLER_OUTBOUND: ctx.exports.BoundCallback({ props: {
        marker: url.searchParams.get('marker'), credential: 'synthetic-fixed-program-pass',
      } }) } : {}),
    } } };
    return isolate.getEntrypoint(undefined, options).fetch(request);
  }
};`;

describe('request capabilities through the real worker loader', () => {
  let port = 0;
  let child = null;
  let dir = '';
  beforeAll(async () => {
    port = await freePort();
    const config = writeWorkerdConfig({ workerCode, port, providerOrigin: 'http://unused/', compatibilityDate: '2026-07-01' });
    dir = config.dir;
    child = await spawnWorkerd({ binPath: resolveWorkerdBin(), configPath: config.configPath, port });
  }, 120_000);
  afterAll(() => {
    child?.kill('SIGKILL');
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('delivers different RPC capabilities to concurrent invocations of the same cached code', async () => {
    const people = ['alice', 'bob', 'alice'];
    const results = await Promise.all(people.map(async (person) => {
      const response = await fetch(`http://127.0.0.1:${port}/bound?person=${person}`);
      expect(response.status).toBe(200);
      return response.json();
    }));
    expect(results).toEqual(people.map((person) => ({ person, static: 'shared-code' })));
  });

  it('refuses execution without grants for this invocation', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/unbound`);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'ISOLATE_FAILED', message: 'The host did not supply per-request bindings' } });
  });

  it('uses a new private callback reference for the same caller, credential and scope in a warm isolate', async () => {
    for (const [index, marker] of ['first', 'second'].entries()) {
      const response = await fetch(`http://127.0.0.1:${port}/callback?person=alice&marker=${marker}`);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(JSON.parse(body)).toEqual({ callbacks: index + 1, reply: { marker, person: 'alice', kind: 'program', scope: 'blog' } });
      expect(body).not.toContain('synthetic-fixed-program-pass');
    }
  });
});
