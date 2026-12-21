import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capability, IsolatePool } from '@mosetta/isolate';
import { capability as loaderCapability, createLoader } from '@mosetta/isolate/loader';

import { eachEngine } from './engines.mjs';

const defaults = { processes: 1, timeoutMs: 10000, debug: process.env.WORKERD_TEST_DEBUG === '1' };
const request = (path, init) => new Request('https://notes.invalid/' + path, init);

test('capability rejects empty, non-callable and reserved methods before loading workerd', () => {
  for (const create of [capability, loaderCapability]) {
    assert.throws(() => create({}), TypeError);
    assert.throws(() => create({ saveNote: 1 }), TypeError);
    for (const key of ['', '__proto__', 'then', 'constructor', 'path/segment']) {
      assert.throws(() => create({ [key]: () => null }), TypeError);
    }
  }
});

eachEngine('explicit host methods work through call, batch and fetch', async (options, t) => {
  const pool = new IsolatePool({ ...defaults, ...options });
  t.after(() => pool.dispose());
  const writes = [];
  let failures = 0;
  const notes = capability({
    async saveNote(key, value) {
      writes.push([key, value]);
      return { id: writes.length, value };
    },
    query(key) {
      return writes.find(([k]) => key === k)?.[1];
    },
    fail() {
      failures++;
      throw Error('host failure');
    },
  });
  const source = `
    export function save(key, value) { return this.bindings.notes.saveNote(key, value); }
    export function read(key) { return this.bindings.notes.query(key); }
    export function remove() { return this.bindings.notes.removeNote(); }
    export function fail() { return this.bindings.notes.fail(); }
    export async function fetch(req, env, ctx) {
      const { id } = await ctx.props.bindings.notes.saveNote('http', await req.text());
      return Response.json({ id });
    }
  `;
  const worker = await pool.create({ source, capabilities: { notes } });
  const bytes = Uint8Array.of(42, 0, 255, 7).subarray(1, 3);
  const value = { title: 'чтение', fields: [undefined, 10n, bytes, bytes.slice().buffer] };
  assert.deepEqual(await worker.call('save', 'a', value), { id: 1, value });
  assert.deepEqual(writes, [['a', value]]);
  assert.deepEqual(
    await worker.batch([
      ['read', 'a'],
      ['save', 'b', 42],
      ['read', 'b'],
    ]),
    [value, { id: 2, value: 42 }, 42]
  );
  const result = await worker.fetch(request('save', { method: 'POST', body: 'hello' }));
  assert.deepEqual(await result.json(), { id: 3 });
  assert.deepEqual(writes.at(-1), ['http', 'hello']);
  await assert.rejects(worker.call('remove'), /index 0/);
  await assert.rejects(worker.batch([['read', 'a'], ['fail'], ['save', 'ignored', 1]]), /index 1/);
  assert.equal(failures, 1);
  assert.equal(writes.length, 3);
  assert.equal(await worker.call('read', 'http'), 'hello');
  assert.equal(pool.snapshot().grants, 0);
});

eachEngine('a fetch capability forwards a Request and returns the host Response', async (options, t) => {
  const pool = new IsolatePool({ ...defaults, ...options });
  t.after(() => pool.dispose());
  const received = [];
  const service = capability({
    async fetch(req) {
      received.push([req instanceof Request, req.url, req.method, req.headers.get('x-id'), await req.text()]);
      return new Response('saved', { status: 201, headers: { 'x-note': '42' } });
    },
  });
  const worker = await pool.create({
    capabilities: { service },
    source: 'export function fetch(req, env, ctx) { return ctx.props.bindings.service.fetch(req); }',
  });
  const response = await worker.fetch(request('note', { method: 'PUT', body: 'content', headers: { 'x-id': '7' } }));
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('x-note'), '42');
  assert.equal(await response.text(), 'saved');
  assert.deepEqual(received, [[true, 'https://notes.invalid/note', 'PUT', '7', 'content']]);
  assert.equal(pool.snapshot().grants, 0);
});

eachEngine('warm loader grants are per request and never inferred from binding names', async (options, t) => {
  const loader = createLoader({ ...defaults, ...options });
  t.after(() => loader.dispose());
  const stub = loader.get('shared', () => ({
    mainModule: 'worker.js',
    compatibilityDate: '2026-09-01',
    modules: {
      'worker.js': `
        let previous;
        export default {
          async fetch(req, env, ctx) {
            const { notes, DATABASE } = ctx.props.bindings;
            const path = new URL(req.url).pathname;
            if (path === '/data') return Response.json(DATABASE);
            if (path === '/implicit') return new Response(await DATABASE.query());
            if (path === '/remember') previous = notes;
            if (path === '/reuse') {
              if (!previous) return new Response('cold');
              try { return new Response(await previous.who()); }
              catch { return new Response('revoked'); }
            }
            return new Response(await notes.who());
          }
        };
      `,
    },
  }));
  async function hit(path, bindings) {
    const entry = stub.getEntrypoint(undefined, { props: { bindings } });
    const response = await entry.fetch(request(path));
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return text;
  }
  assert.equal(await hit('data', { DATABASE: { query: 'plain data' } }), '{"query":"plain data"}');
  let implicit = 0;
  await assert.rejects(hit('implicit', { DATABASE: { query: () => String(++implicit) } }), TypeError);
  assert.equal(implicit, 0);
  assert.equal(loader.activeCapabilityCount, 0);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const slow = loaderCapability({
    async who() {
      entered.resolve();
      await release.promise;
      return 'first';
    },
  });
  const fast = capability({ who: () => 'second' });
  const first = hit('first', { notes: slow });
  try {
    await Promise.race([entered.promise, first]);
    assert.equal(await hit('remember', { notes: fast }), 'second');
    assert.equal(loader.activeCapabilityCount, 1);
  } finally {
    release.resolve();
  }
  assert.equal(await first, 'first');
  assert.equal(loader.activeCapabilityCount, 0);
  assert.equal(await hit('reuse', { notes: capability({ who: () => 'third' }) }), 'revoked');
  assert.equal(loader.activeCapabilityCount, 0);
});

eachEngine('selected notifications submitted at return are drained without extending access after EOF', async (options, t) => {
  const loader = createLoader({ ...defaults, ...options, flushBindings: ['audit'] });
  t.after(() => loader.dispose());
  const stub = loader.get('notifications', () => ({
    mainModule: 'worker.js',
    modules: {
      'worker.js': `let previous;
        export default {
          async fetch(req, env, ctx) {
            if (previous) {
              try { await previous.write('unexpected'); return new Response('leaked'); } catch {}
            }
            previous = ctx.props.bindings.audit;
            ctx.waitUntil(previous.write(new URL(req.url).pathname));
            return new Response('returned');
          }
        } `,
    },
  }));
  const events = [];
  for (let i = 0; i < 10; i++) {
    const audit = capability({
      async write(value) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push(value);
      },
    });
    const result = await stub.getEntrypoint(undefined, { props: { bindings: { audit } } }).fetch(request(String(i)));
    assert.equal(await result.text(), 'returned');
    assert.equal(events[i], '/' + i);
    assert.equal(loader.activeCapabilityCount, 0);
  }
  assert.equal(events.length, 10);
});

eachEngine('a host binding policy narrows an explicit token and cannot expose unrelated methods', async (options, t) => {
  const loader = createLoader({ ...defaults, ...options, bindingMethods: (key) => (key === 'data' ? ['read'] : null) });
  t.after(() => loader.dispose());
  let writes = 0;
  const data = capability({ read: () => 'ok', write: () => ++writes });
  const guest = loader.load({
    mainModule: 'main.js',
    modules: {
      'main.js': `export default { async fetch(req, env, ctx) {
        const { data } = ctx.props.bindings;
        try { await data.write(); return new Response('leaked'); } catch {}
        return new Response(await data.read());
      }}`,
    },
  });
  const response = await guest.getEntrypoint(undefined, { props: { bindings: { data } } }).fetch(request('read'));
  assert.equal(await response.text(), 'ok');
  assert.equal(writes, 0);
  assert.equal(loader.activeCapabilityCount, 0);
});
