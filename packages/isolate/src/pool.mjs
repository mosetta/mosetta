import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WorkerdLoader } from './loader.mjs';
import { decode, encode } from './wire.mjs';

const adapter = readFileSync(new URL('./adapter.mjs', import.meta.url), 'utf8');
const wire = readFileSync(new URL('./wire.mjs', import.meta.url), 'utf8');
const rpcUrl = 'https://isolate.invalid/';
const maxBytes = 1024 * 1024;
const maxBatch = 1024;

function guestCode(source) {
  return {
    mainModule: 'adapter.js',
    compatibilityDate: '2026-09-01',
    compatibilityFlags: ['enable_request_signal'],
    globalOutbound: null,
    modules: { 'adapter.js': adapter, 'source.js': source, 'wire.js': wire },
  };
}

function requestPayload(calls) {
  if (!Array.isArray(calls)) throw TypeError('Expected an array of calls');
  if (calls.length > maxBatch) throw RangeError('RPC batch exceeds 1024 calls');
  const items = [];
  let size = 2;
  for (const call of calls) {
    if (!Array.isArray(call) || typeof call[0] !== 'string' || call[0].length === 0)
      throw TypeError('Expected [functionName, ...arguments]');
    const text = JSON.stringify(encode(call));
    size += (items.length ? 1 : 0) + Buffer.byteLength(text);
    if (size > maxBytes) throw RangeError('RPC request exceeds 1 MiB');
    items.push(text);
  }
  return '[' + items.join(',') + ']';
}

// Never trust guest-side checks alone, including checks in the adapter itself.
async function readReply(response) {
  let total = 0;
  const chunks = [];
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > maxBytes) throw RangeError('RPC response exceeds 1 MiB');
      chunks.push(chunk);
    }
  }
  const body = Buffer.concat(chunks).toString('utf8');
  if (!response.ok) throw Error('Isolate returned HTTP ' + response.status + ': ' + body.slice(0, 640));
  return body;
}

class Isolate {
  #stub;
  #forget;
  #controller = new AbortController();

  constructor(stub, forget) {
    this.#stub = stub;
    this.#forget = forget;
  }

  #assertOpen() {
    if (!this.#stub) throw Error('Isolate disposed');
  }

  async probe() {
    const response = await this.#stub
      .getEntrypoint(undefined, { props: { operation: 'probe' } })
      .fetch(new Request(rpcUrl, { signal: this.#controller.signal }));
    await readReply(response);
    if (response.status !== 204) throw Error('Invalid startup response');
  }

  async fetch(request) {
    this.#assertOpen();
    if (!(request instanceof Request)) throw TypeError('Expected a Request');
    const signal = AbortSignal.any([request.signal, this.#controller.signal]);
    signal.throwIfAborted();
    return this.#stub.getEntrypoint().fetch(new Request(request, { signal }));
  }

  async call(name, ...args) {
    const [value] = await this.batch([[name, ...args]]);
    return value;
  }

  async batch(calls) {
    this.#assertOpen();
    const payload = requestPayload(calls);
    const count = calls.length;
    if (count === 0) return [];
    const response = await this.#stub
      .getEntrypoint(undefined, { props: { operation: 'batch', maxBytes } })
      .fetch(new Request(rpcUrl, { method: 'POST', body: payload, signal: this.#controller.signal }));
    const values = JSON.parse(await readReply(response));
    if (!Array.isArray(values) || values.length !== count) throw Error('Invalid RPC reply');
    return values.map(decode);
  }

  async dispose() {
    if (!this.#stub) return;
    this.#stub = undefined;
    this.#controller.abort();
    this.#forget();
    this.#forget = undefined;
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}

/** A local pool of separately keyed JavaScript modules. The caller owns its lifetime. */
export class IsolatePool {
  #loader;
  #handles = new Map();
  #closing;

  constructor(options) {
    this.#loader = new WorkerdLoader({
      ...options,
      policy: (_site, key) => this.#handles.get(key)?.policy ?? {},
    });
  }

  async ready() {
    await this.#loader.ready();
  }

  snapshot() {
    return this.#loader.snapshot();
  }

  async create({ source, name, limits = {}, fresh = false }) {
    if (this.#closing) throw Error('Pool disposed');
    if (typeof source !== 'string' || !source.trim()) throw TypeError('Expected non-empty module source');
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw TypeError('Invalid isolate name');
    if (typeof fresh !== 'boolean') throw TypeError('Expected boolean fresh option');
    if (limits === null || typeof limits !== 'object' || Array.isArray(limits))
      throw TypeError('Invalid isolate limits');
    const { cpuMs, startupCpuMs, memoryMb, timeoutMs } = limits;
    // The label is not a cache key: two independently created handles never share a module instance.
    const key = randomUUID() + (name ? ':' + name : '');
    const stub = this.#loader.get(key, () => guestCode(source));
    const isolate = new Isolate(stub, () => {
      this.#handles.delete(key);
      this.#loader.forget(key);
    });
    this.#handles.set(key, { isolate, policy: { cpuMs, startupCpuMs, memoryMb, timeoutMs, fresh } });
    try {
      await isolate.probe();
      if (this.#closing) throw Error('Pool disposed');
      return isolate;
    } catch (error) {
      await isolate.dispose();
      throw error;
    }
  }

  async dispose() {
    if (!this.#closing) {
      const releases = Array.from(this.#handles.values(), ({ isolate }) => isolate.dispose());
      this.#closing = Promise.all([...releases, this.#loader.dispose()]).then(() => {});
    }
    return this.#closing;
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}
