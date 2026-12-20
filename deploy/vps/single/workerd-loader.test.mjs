import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { WorkerdLoader } from '@mosetta/node-host';

const binary = process.env.MOSETTA_WORKERD_BINARY;
const sha256 = process.env.MOSETTA_WORKERD_SHA256;
const native = binary || sha256 ? test : test.skip;
const source = `
let id, previous;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
export const alternate={fetch:()=>new Response('named')};
export default {async fetch(req,env,ctx){
  id??=crypto.randomUUID();
  const b=ctx.props.bindings;
  const path=new URL(req.url).pathname;
  if(path==='/cpu'){for(;;){}}
  if(path==='/mem'){
    const blocks=[];
    for(let i=0;i<513;i++)blocks.push(new Uint8Array(1024*1024).fill(1));
    await delay(50);return new Response(String(blocks.length));
  }
  if(path==='/io')await delay(400);
  if(path==='/slow')await delay(5000);
  if(path==='/hold')return new Response(new ReadableStream({async start(c){
    const send=s=>c.enqueue(new TextEncoder().encode(s));
    send(id);await delay(700);send(b.SECRETS?await b.SECRETS.get('s'):'done');c.close()
  }}),{headers:{'content-type':'text/event-stream'}});
  if(path==='/echo')return new Response(req.body,{headers:[['set-cookie','a=1'],['set-cookie','b=2'],['x-mosetta-runner-outcome','cpu']]});
  if(path==='/empty')return new Response(null,{status:204});
  if(path==='/grant'){
    await delay(10);
    const res=await b.STORE_0.get('key');
    const secret=await b.SECRETS.get('s');
    const bytes=await b.DATABASE.query('test',[new Uint8Array([0,255])]);
    await b.TELEMETRY.emit([{id:b.tag}]);
    const reply=await b.CODE_IO.fetch(new Request('https://test.invalid/echo',{method:'POST',body:'body-'+b.tag}));
    previous=b.SECRETS;
    return Response.json([id,b.tag,secret,await res.text(),Array.from(bytes),await reply.text()]);
  }
  if(path==='/old'){
    try{return new Response(await previous.get('s'))}catch{return new Response('revoked')}
  }
  if(path==='/network'){
    try{await fetch('https://network.invalid/');return new Response('open')}
    catch(e){return new Response(e.message.includes('not permitted')?'blocked':'other')}
  }
  return new Response(id);
}}`;
function code(text = source) {
  return { compatibilityDate: '2024-11-01', mainModule: 'worker.js', modules: { 'worker.js': text } };
}
const request = (path, init) => new Request('https://test.invalid/' + path, init);
const hit = (stub, path = '', bindings = {}, init) =>
  stub.getEntrypoint(undefined, { props: { bindings } }).fetch(request(path, init));
async function withPool(options, run) {
  const pool = new WorkerdLoader({
    binary,
    sha256,
    processes: 1,
    debug: process.env.WORKERD_TEST_DEBUG === '1',
    ...options,
  });
  try {
    await pool.ready();
    await run(pool);
  } finally {
    await pool.dispose();
    assert.equal(pool.activeCapabilityCount, 0);
    assert.equal(pool.snapshot().active, 0);
  }
}
test('refuse unknown runtime and invalid settings before spawning', async () => {
  assert.throws(() => new WorkerdLoader({ binary: 'missing', sha256: '0'.repeat(64), cpuMs: 0 }));
  const file = import.meta.filename;
  const hash = createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
  for (const sha256 of [hash, '1'.repeat(64)]) {
    const pool = new WorkerdLoader({ binary: file, sha256 });
    try {
      await assert.rejects(pool.ready(), /pinned workerd/);
    } finally {
      await pool.dispose();
    }
  }
});
native('cold calls share code, concurrent capabilities stay private and expire after EOF', async () => {
  await withPool({ cpuMs: 750 }, async (pool) => {
    let built = 0;
    const stub = pool.get('sys:demo:rev', async () => {
      built++;
      await sleep(15);
      return code();
    });
    const seen = [];
    async function run(tag) {
      const bindings = {
        tag,
        SECRETS: { get: (k) => tag + '-' + k },
        STORE_0: { get: (key) => new Response(tag + '-' + key) },
        DATABASE: { query: (q, p) => p[0] },
        TELEMETRY: { emit: (events) => seen.push(events[0].id) },
        CODE_IO: {
          async fetch(req) {
            return new Response(await req.text());
          },
        },
      };
      const r = await hit(stub, 'grant', bindings);
      assert.equal(r.status, 200);
      const [id, ...out] = await r.json();
      assert.deepEqual(out, [tag, tag + '-s', tag + '-key', [0, 255], 'body-' + tag]);
      return id;
    }
    const ids = await Promise.all(['one', 'two'].map(run));
    assert.equal(built, 1);
    assert.equal(ids[0], ids[1]);
    assert.deepEqual(seen.sort(), ['one', 'two']);
    assert.equal(pool.activeCapabilityCount, 0);
    assert.equal(await (await hit(stub, 'old')).text(), 'revoked');
    assert.equal(await (await hit(stub, 'network')).text(), 'blocked');
    const response = await hit(stub, 'echo', {}, { method: 'POST', body: new Uint8Array([0, 12, 255]) });
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 12, 255]);
    assert.deepEqual(response.headers.getSetCookie(), ['a=1', 'b=2']);
    assert.equal(pool.snapshot().cpu, 0);
    assert.equal((await hit(stub, 'empty')).status, 204);
    assert.equal(await (await stub.getEntrypoint('alternate').fetch(request(''))).text(), 'named');
    const once = pool.load(code());
    assert.notEqual(await (await hit(once)).text(), await (await hit(once)).text());
    assert.equal(pool.warmIsolateCount, 1);
  });
});
native('stream keeps its grants, cancellation releases the slot, overloaded calls fail fast', async () => {
  await withPool({ maxActive: 1, cpuMs: 750 }, async (pool) => {
    const stub = pool.get('prj:one:stream', () => code());
    const grants = { SECRETS: { get: () => 'tail' } };
    for (const mode of ['read', 'cancel', 'abort']) {
      const controller = new AbortController();
      const res = await hit(stub, 'hold', grants, { signal: controller.signal });
      const r = res.body.getReader();
      assert.equal((await r.read()).value.length, 36);
      assert.equal(pool.activeCapabilityCount, 1);
      const rejected = await hit(stub);
      assert.equal(rejected.status, 503);
      assert(rejected.headers.has('retry-after'));
      if (mode === 'read') {
        assert.equal(new TextDecoder().decode((await r.read()).value), 'tail');
        assert.equal((await r.read()).done, true);
      } else if (mode === 'cancel') {
        await r.cancel();
      } else {
        controller.abort();
        await assert.rejects(r.read());
      }
      assert.equal(pool.activeCapabilityCount, 0);
      assert.equal(pool.snapshot().active, 0);
    }
  });
});
native('a CPU or memory cutoff preserves a concurrent response in the same process', async () => {
  await withPool({ cpuMs: 750, memoryMb: 32, threshold: 2 }, async (pool) => {
    const a = pool.get('prj:A:app', () => code()),
      b = pool.get('prj:B:app', () => code());
    const original = await (await hit(b)).text();
    for (const kind of ['cpu', 'mem']) {
      const stream = (await hit(b, 'hold')).body.getReader();
      assert.equal(new TextDecoder().decode((await stream.read()).value), original);
      const bad = await hit(a, kind);
      assert.equal(bad.status, 546);
      assert.equal(await bad.text(), kind === 'cpu' ? 'Worker cpu' : 'Worker memory');
      assert.equal(new TextDecoder().decode((await stream.read()).value), 'done');
      assert.equal((await stream.read()).done, true);
      assert.equal(await (await hit(b)).text(), original);
    }
    assert.equal((await hit(pool.get('prj:A:other', () => code()))).status, 503);
    assert.equal(pool.snapshot().starts, 1);
    assert.equal(pool.snapshot().crashes, 0);
  });
});
native('startup limit, deadline, rotation and process recovery', async () => {
  await withPool({ cpuMs: 500, startupCpuMs: 250, maxWarm: 2, threshold: 10 }, async (pool) => {
    const failure = await hit(pool.load(code('for(;;){};' + source)));
    assert.equal(failure.status, 546);
    await failure.text();
    for (const name of ['a', 'b', 'c'])
      assert.equal((await (await hit(pool.get(name, () => code()))).text()).length, 36);
    assert.equal(pool.snapshot().rotations, 1);
    const pid = pool.snapshot().workers[0].pid;
    process.kill(pid, 'SIGKILL');
    for (let i = 0; i < 100 && !pool.snapshot().crashes; i++) await sleep(10);
    assert.equal(pool.snapshot().crashes, 1);
    const res = await hit(pool.get('c', () => code()));
    assert.equal(res.status, 200);
    await res.text();
    assert.notEqual(pool.snapshot().workers[0].pid, pid);
  });
  await withPool({ timeoutMs: 100 }, async (pool) => {
    const res = await hit(
      pool.get('late', async () => {
        await sleep(300);
        return code();
      }),
      'slow'
    );
    assert.equal(res.status, 546);
    assert.equal(pool.snapshot().timeout, 1);
  });
});
native('the host assigns separate budgets and cannot grant network to explicitly closed workers', async () => {
  await withPool(
    { processes: 2, policy: (site) => (site === 'A' ? { cpuMs: 180, memoryMb: 48 } : { cpuMs: 650, memoryMb: 128 }) },
    async (pool) => {
      // ready() is invoked before the handler supplies the default public transport.
      const calls = [];
      pool.setPublicFetch(async (request) => {
        calls.push(request.url);
        return new Response('public');
      });
      const a = pool.get('prj:A:app', () => code());
      const b = pool.get('prj:B:app', () => ({ ...code(), globalOutbound: null }));
      assert.equal(await (await hit(a, 'network')).text(), 'open');
      assert.equal(await (await hit(b, 'network')).text(), 'blocked');
      assert.deepEqual(calls, ['https://network.invalid/']);
      const workers = pool.snapshot().workers;
      assert.deepEqual(
        workers.map((w) => [w.cpuMs, w.memoryMb]).sort((a, b) => a[0] - b[0]),
        [
          [180, 48],
          [650, 128],
        ]
      );
      const ok = await hit(a, 'io');
      assert.equal(ok.status, 200);
      await ok.text();
      const res = await hit(a, 'cpu');
      assert.equal(res.status, 546);
      await res.text();
      assert.equal(pool.snapshot().cpu, 1);
      const live = await hit(b);
      assert.equal(live.status, 200);
      await live.text();
    }
  );
});
native('declared WASM assets stay binary across the host transport', async () => {
  await withPool({ cpuMs: 750 }, async (pool) => {
    const hex = '0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b';
    const main = code(
      `import mod from './add.wasm'; const {add}=new WebAssembly.Instance(mod).exports;export default {fetch:()=>new Response(String(add(19,23)))}`
    );
    main.modules['add.wasm'] = { wasm: Uint8Array.from(Buffer.from(hex, 'hex')).buffer };
    const res = await hit(pool.load(main));
    assert.equal(await res.text(), '42');
  });
});

native('small and large metadata preserve Unicode and keep control headers private', async () => {
  await withPool({}, async (pool) => {
    const guest = pool.get('metadata', () => code(`
      export default { fetch(req, env, ctx) {
        return Response.json([req.headers.get('x-mosetta-runner-meta'), ctx.props.bindings.text]);
      } }
    `));
    for (const text of ['Проверка', '🕊'.repeat(4096)]) {
      const result = await hit(guest, 'data', { text }, { headers: { 'x-mosetta-runner-meta': 'bad' } });
      assert.deepEqual(await result.json(), [null, text]);
    }
  });
});

native('overlapping global fetch quotas are independent and reset on warm use', async () => {
  const events = [], visits = [];
  const pool = new WorkerdLoader({
    binary, sha256, processes: 1, maxSubrequests: 1, onLimit: (...event) => events.push(event),
  });
  pool.setPublicFetch(async request => {
    visits.push(request.url);
    await sleep(20);
    return new Response('ok');
  });
  try {
    const worker = pool.get('quota', () => code(`
      export default { async fetch(req) {
        const results = [];
        for (let i = 0; i < 3; i++) {
          try { results.push(await (await fetch(req.url)).text()); }
          catch { results.push('denied'); }
        }
        return Response.json(results);
      }}
    `)).getEntrypoint();
    const run = async path => {
      const result = await worker.fetch(request(path));
      assert.deepEqual(await result.json(), ['ok', 'denied', 'denied']);
    };
    await Promise.all(['a', 'b'].map(run));
    await run('c');
    assert.deepEqual(visits.sort(), ['a', 'b', 'c'].map(path => request(path).url));
    assert.deepEqual(events, Array(3).fill(['subrequests', 'quota']));
    assert.equal(pool.warmIsolateCount, 1);
    assert.equal(pool.activeCapabilityCount, 0);
  } finally { await pool.dispose(); }
});

native('process retirement drains the final stream and admits the next call on a new process', async () => {
  await withPool({ maxRequestsPerProcess: 2 }, async pool => {
    const stub = pool.get('limited', () => code());
    const id = await (await hit(stub)).text();
    const before = pool.snapshot().workers[0].pid;
    const final = await hit(stub, 'hold', { SECRETS: { get: async () => 'last' } });
    assert.equal((await hit(stub)).status, 503);
    assert.equal(await final.text(), id + 'last');
    assert.equal(pool.activeCapabilityCount, 0);
    const next = await hit(stub);
    assert.equal(next.status, 200);
    assert.notEqual(await next.text(), id);
    assert.notEqual(pool.snapshot().workers[0].pid, before);
    assert.equal(pool.snapshot().rotations, 1);
  });
});
