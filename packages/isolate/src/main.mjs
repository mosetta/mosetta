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

async function rpc(entry, method, args) {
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

export class Store extends WorkerEntrypoint {
  get(...a) {
    return rpc(this, 'get', a);
  }
  list(...a) {
    return rpc(this, 'list', a);
  }
  conditionalGet(...a) {
    return rpc(this, 'conditionalGet', a);
  }
  put(...a) {
    return rpc(this, 'put', a);
  }
  delete(...a) {
    return rpc(this, 'delete', a);
  }
}
export class Secrets extends WorkerEntrypoint {
  get(...a) {
    return rpc(this, 'get', a);
  }
}
export class Database extends WorkerEntrypoint {
  query(...a) {
    return rpc(this, 'query', a);
  }
  batch(...a) {
    return rpc(this, 'batch', a);
  }
  migrate(...a) {
    return rpc(this, 'migrate', a);
  }
}
export class Telemetry extends WorkerEntrypoint {
  emit(...a) {
    return rpc(this, 'emit', a);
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
      for (const [name, type, cap] of caps) props.bindings[name] = ctx.exports[type]({ props: { id: cap } });
      const request = new Request(url, {
        method,
        headers,
        body: hasBody ? req.body : null,
        signal: req.signal,
        redirect: 'manual',
      });
      const res = await stub.getEntrypoint(entry, { props }).fetch(request);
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
