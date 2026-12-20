import http from 'node:http';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { pack, unpack, PacketLimitError, headersOf } from './wire.mjs';
import { collect } from './rpc.mjs';

export const uid = () => crypto.randomUUID();
const methods = {
  Store: ['get', 'list', 'put', 'conditionalGet', 'delete'],
  Database: ['query', 'batch', 'migrate'],
  Secrets: ['get'],
  Outbound: ['fetch'],
  Telemetry: ['emit'],
};
function bounded(value, mib, label) {
  try {
    return pack(value, mib * 1024 * 1024);
  } catch (error) {
    if (error instanceof PacketLimitError) throw Error(label + ' exceeds ' + mib + ' MiB');
    throw error;
  }
}
function writePacket(res, payload) {
  res.writeHead(200, {
    'content-type': typeof payload === 'string' ? 'application/json' : 'application/octet-stream',
    'x-mosetta-runner-outcome': 'data',
  });
  res.end(payload);
}
function reject(res) {
  if (res.headersSent) return res.destroy();
  res.writeHead(403, { 'x-mosetta-runner-outcome': 'denied' }).end();
}
async function respond(res, value) {
  if (!(value instanceof Response)) return writePacket(res, pack(value));
  if (res.destroyed) return value.body?.cancel();
  for (const [k, v] of headersOf(value.headers)) res.appendHeader(k, v);
  res.writeHead(value.status, { 'x-mosetta-runner-outcome': 'response' });
  if (!value.body) return res.end();
  res.flushHeaders();
  await pipeline(Readable.fromWeb(value.body), res);
}
export class Broker {
  constructor(bindingType = () => null) {
    this.bindingType = bindingType;
  }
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
    record.bytes ??= bounded({ code, outbound }, 16, 'Module graph');
    this.codes.set(id, record.bytes);
  }
  prepare(ticket, scope, input, req, props) {
    const caps = [],
      data = [];
    for (const [key, value] of Object.entries(props.bindings ?? {})) {
      const type = this.bindingType(key);
      if (type != null && !Object.hasOwn(methods, type)) throw TypeError('Unknown capability type');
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
    this.invocations.set(ticket, bounded(meta, 2, 'Request metadata'));
  }
  async route(req, res) {
    const [, path, id, op] = req.url.split('/');
    if (req.method === 'GET') {
      const data = (path === 'invoke' ? this.invocations : path === 'code' ? this.codes : null)?.get(id);
      if (!data) return reject(res);
      return writePacket(res, data);
    }
    if (req.method !== 'POST' || path !== 'rpc') return reject(res);
    const grant = this.grants.get(id);
    if (!grant || !methods[grant.type].includes(op)) return reject(res);
    const maxBytes = 8 * 1024 * 1024;
    const args = unpack(await collect(req, maxBytes, 'Capability argument limit'), maxBytes);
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
