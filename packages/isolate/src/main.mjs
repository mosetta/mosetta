import { WorkerEntrypoint } from 'cloudflare:workers';
import { pack, unpack, decode, headersOf, unbase64 } from './wire.mjs';

const origin = 'http://broker';
const utf8 = new TextDecoder();
async function read(env, path) {
  const res = await env.BROKER.fetch(origin + path);
  if (!res.ok) throw Error('Worker data unavailable');
  if (res.headers.get('content-type') === 'application/json') return decode(await res.json());
  return unpack(new Uint8Array(await res.arrayBuffer()));
}

// Only explicitly selected, short notifications participate. Awaiting all
// host work here could delay headers or deadlock a streaming fetch.
const notifications = new Map();
function rpc(entry, method, args) {
  const started = invoke(entry, method, args);
  const scope = notifications.get(entry.ctx.props.id);
  if (scope) {
    scope.add(started);
    const done = () => scope.delete(started);
    started.then(done, done);
  }
  return started;
}
async function invoke(entry, method, args) {
  const { id } = entry.ctx.props;
  const res = await entry.env.BROKER.fetch(origin + '/rpc/' + id + '/' + method, {
    method: 'POST',
    body: pack(args, 8 * 1024 * 1024),
    redirect: 'manual',
  });
  const result = res.headers.get('x-mosetta-runner-outcome');
  if (result === 'denied') throw Error('Capability unavailable');
  if (result === 'data') return unpack(new Uint8Array(await res.arrayBuffer()));
  const headers = headersOf(res.headers);
  return new Response(res.body, { headers, status: res.status });
}

// Workerd RPC only exposes prototype methods. Build a private prototype
// for this grant, without eval, generated source or a shared mutable registry.
export class Capability extends WorkerEntrypoint {
  constructor(ctx, env) {
    super(ctx, env);
    const prototype = Object.create(Capability.prototype);
    for (const method of ctx.props.methods) {
      Object.defineProperty(prototype, method, {
        value:
          method === 'fetch'
            ? Outbound.prototype.fetch
            : function (...args) {
                return rpc(this, method, args);
              },
      });
    }
    Object.setPrototypeOf(this, prototype);
  }
}
export class Outbound extends WorkerEntrypoint {
  async fetch(req) {
    const init = { method: req.method, headers: headersOf(req.headers) };
    if (req.body) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req.body) {
        size += chunk.byteLength;
        if (size > 4 * 1024 * 1024) return new Response('Outbound body limit', { status: 413 });
        chunks.push(chunk);
      }
      if (chunks.length === 1) init.body = chunks[0];
      else {
        const body = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          body.set(chunk, offset);
          offset += chunk.byteLength;
        }
        init.body = body;
      }
    }
    return rpc(this, 'fetch', [req.url, init]);
  }
}
// A guest may submit an RPC to waitUntil immediately before returning.
// Cross the same local RPC queue before sampling pending notifications.
// This entrypoint stays private to the dispatcher. It grants no host access.
export class Barrier extends WorkerEntrypoint {
  flush() {}
}

async function dispatch(ctx, stub, entry, props, request, caps) {
  const tracked = caps.filter((cap) => cap[3]);
  const handle = stub.getEntrypoint(entry, { props });
  if (!tracked.length) return handle.fetch(request);
  const pending = new Set();
  for (const [, , id] of tracked) notifications.set(id, pending);
  try {
    const response = await handle.fetch(request);
    await ctx.exports.Barrier({ props: {} }).flush();
    if (pending.size) await Promise.allSettled([...pending]);
    return response;
  } finally {
    for (const [, , id] of tracked) notifications.delete(id);
  }
}

function failure(status, outcome) {
  return new Response('Worker ' + outcome, {
    status,
    headers: { 'cache-control': 'no-store', 'x-mosetta-runner-outcome': outcome },
  });
}
export default {
  async fetch(req, env, ctx) {
    const path = new URL(req.url).pathname;
    if (path === '/ready') return new Response('ready');
    try {
      const meta = req.headers.get('x-mosetta-runner-meta');
      const input = meta ? decode(JSON.parse(utf8.decode(unbase64(meta)))) : await read(env, path);
      const { id, fresh, entry, props, caps, method, url, headers, hasBody } = input;
      const make = async () => {
        const { code, outbound } = await read(env, '/code/' + id);
        code.globalOutbound = outbound ? ctx.exports.Outbound({ props: { id: outbound } }) : null;
        return code;
      };
      const stub = fresh ? env.LOADER.load(await make()) : env.LOADER.get(id, make);
      for (const [name, methods, cap] of caps)
        props.bindings[name] = ctx.exports.Capability({ props: { id: cap, methods } });
      const request = new Request(url, {
        method,
        headers,
        body: hasBody ? req.body : null,
        signal: req.signal,
        redirect: 'manual',
      });
      const res = await dispatch(ctx, stub, entry, props, request, caps);
      return new Response(res.body, {
        headers: headersOf(res.headers),
        status: res.status,
        statusText: res.statusText,
      });
    } catch (e) {
      if (
        (e.overloaded && e.message === 'Worker exceeded CPU time limit') ||
        e.message === 'Failed to start Worker:\nError: Worker exceeded CPU time limit'
      )
        return failure(546, 'cpu');
      if (e.overloaded && e.message === 'Worker has exceeded memory limit.') return failure(546, 'memory');
      console.error('Host dispatch error', String(e).slice(0, 200), Boolean(e.overloaded));
      return failure(502, 'failed');
    }
  },
};
