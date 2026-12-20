import http from 'node:http';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { encode, decode, headersOf } from './wire.mjs';

export const uid = () => crypto.randomUUID();
const methods = {
  Store: ['get', 'list', 'put', 'conditionalGet', 'delete'],
  Database: ['query', 'batch', 'migrate'],
  Secrets: ['get'],
  Outbound: ['fetch'],
  Telemetry: ['emit'],
};
const names = {
  SECRETS: 'Secrets',
  DATABASE: 'Database',
  TELEMETRY: 'Telemetry',
  CALLER_OUTBOUND: 'Outbound',
  PERSONAL_MEMORY: 'Outbound',
  PLATFORM: 'Outbound',
  CODE_IO: 'Outbound',
};

function writeData(res, value) {
  const payload = JSON.stringify(encode(value));
  res.writeHead(200, { 'content-type': 'application/json', 'x-mosetta-runner-outcome': 'data' });
  res.end(payload);
}
function reject(res) {
  if (res.headersSent) return res.destroy();
  res.writeHead(403, { 'x-mosetta-runner-outcome': 'denied' }).end();
}
async function respond(res, value) {
  if (!(value instanceof Response)) return writeData(res, value);
  if (res.destroyed) return value.body?.cancel();
  for (const [k, v] of headersOf(value.headers)) res.appendHeader(k, v);
  res.writeHead(value.status, { 'x-mosetta-runner-outcome': 'response' });
  if (!value.body) return res.end();
  res.flushHeaders();
  await pipeline(Readable.fromWeb(value.body), res);
}
export class Broker {
  grants = new Map();
  codes = new Map();
  invocations = new Map();
  server = http.createServer((req, res) => this.route(req, res).catch(() => reject(res)));
  async open(socket) {
    this.server.listen(socket);
    await once(this.server, 'listening');
  }
  async close() {
    this.grants.clear();
    this.codes.clear();
    this.invocations.clear();
    const done = new Promise((resolve) => this.server.close(resolve));
    this.server.closeAllConnections();
    await done;
  }
  grant(type, target, scope, id = uid()) {
    this.grants.set(id, { type, target });
    scope.add(id);
    return id;
  }
  revoke(scope) {
    for (const id of scope) this.grants.delete(id);
    scope.clear();
  }
  // Only immutable code and its static outbound service can outlive a call.
  // Request capabilities are freshly generated even on a warm cache hit.
  register(record, defaultOutbound) {
    const { id, source, scope } = record;
    // A null outbound is an explicit denial, including migrations and validation workers.
    const { globalOutbound = defaultOutbound, ...code } = source;
    if (globalOutbound != null && typeof globalOutbound.fetch !== 'function') throw Error('Invalid outbound service');
    const outbound = globalOutbound ? this.grant('Outbound', globalOutbound, scope, id) : null;
    const bytes = record.bytes ?? JSON.stringify(encode({ code, outbound }));
    if (Buffer.byteLength(bytes) > 16 * 1024 * 1024) throw Error('Module graph exceeds 16 MiB');
    record.bytes = bytes;
    this.codes.set(id, bytes);
  }
  prepare(ticket, scope, input, req, props) {
    const caps = [],
      data = [];
    for (const [key, value] of Object.entries(props.bindings ?? {})) {
      const type = /^(STORE|GRANT)_\d+$/.test(key) ? 'Store' : Object.hasOwn(names, key) ? names[key] : null;
      if (type && value && methods[type].some((m) => typeof value[m] === 'function')) {
        caps.push([key, type, this.grant(type, value, scope)]);
      } else data.push([key, value]);
    }
    const meta = {
      ...input,
      method: req.method,
      url: req.url,
      headers: headersOf(req.headers),
      hasBody: !!req.body,
      caps,
      props: { ...props, bindings: Object.fromEntries(data) },
    };
    const payload = JSON.stringify(encode(meta));
    if (Buffer.byteLength(payload) > 2 * 1024 * 1024) throw Error('Request metadata exceeds 2 MiB');
    this.invocations.set(ticket, payload);
  }
  async route(req, res) {
    const [, path, id, op] = req.url.split('/');
    if (req.method === 'GET') {
      const data = (path === 'invoke' ? this.invocations : path === 'code' ? this.codes : null)?.get(id);
      if (!data) return reject(res);
      res.setHeader('content-type', 'application/json');
      res.end(data);
      return;
    }
    if (req.method !== 'POST' || path !== 'rpc') return reject(res);
    const grant = this.grants.get(id);
    if (!grant || !methods[grant.type].includes(op)) return reject(res);
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) return reject(res);
      chunks.push(chunk);
    }
    const args = decode(JSON.parse(Buffer.concat(chunks).toString()));
    if (!Array.isArray(args) || grant !== this.grants.get(id)) return reject(res);
    if (op === 'fetch') {
      const [url, init] = args;
      const signal = new AbortController();
      res.once('close', () => {
        if (!res.writableFinished) signal.abort();
      });
      return respond(
        res,
        await grant.target.fetch(new Request(url, { ...init, signal: signal.signal, redirect: 'manual' }))
      );
    }
    return respond(res, await grant.target[op](...args));
  }
}
