import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bindingsFor } from './capability.mjs';
export { capability } from './capability.mjs';
import { RpcRequest, collect } from './rpc.mjs';
import { createLoader } from './loader.mjs';
import { PacketWriter, PacketLimitError, unpack } from './wire.mjs';

const adapter = readFileSync(new URL('./adapter.mjs', import.meta.url), 'utf8');
const wire = readFileSync(new URL('./wire.mjs', import.meta.url), 'utf8');
const rpcUrl = 'https://isolate.invalid/';
const maxBytes = 1024 * 1024;
const maxBatch = 1024;
const parents = new WeakMap();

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
  const packet = new PacketWriter(maxBytes);
  for (const call of calls) {
    if (!Array.isArray(call) || typeof call[0] !== 'string' || call[0].length === 0)
      throw TypeError('Expected [functionName, ...arguments]');
    try {
      packet.push(call);
    } catch (error) {
      if (error instanceof PacketLimitError) throw RangeError('RPC request exceeds 1 MiB');
      throw error;
    }
  }
  return packet.finish();
}

// The loader can also produce a local capacity or deadline response.
async function readReply(response) {
  const bytes =
    response.payload ??
    (response.body ? await collect(response.body, maxBytes, 'RPC response exceeds 1 MiB') : Buffer.alloc(0));
  if (response.status < 200 || response.status >= 300) {
    const message = new TextDecoder().decode(bytes.subarray(0, 2048)).slice(0, 640);
    throw Error('Isolate returned HTTP ' + response.status + ': ' + message);
  }
  return bytes;
}

class Isolate {
  #stub;
  #forget;
  #bindings;
  #controller = new AbortController();

  constructor(stub, bindings, forget) {
    this.#bindings = bindings;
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
    // Keep the original Request alive until EOF. Node follows a cloned
    // Request's parent signal weakly, so GC could otherwise lose cancellation.
    const forwarded = new Request(request, { signal });
    parents.set(forwarded, { request, signal });
    return this.#stub
      .getEntrypoint(undefined, { props: { bindings: this.#bindings } })
      .fetch(forwarded);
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
    const request = new RpcRequest(payload, this.#controller.signal, maxBytes);
    if (this.#bindings) request.props.bindings = this.#bindings;
    const response = await this.#stub.getEntrypoint(undefined, { props: request.props }).fetch(request);
    const values = unpack(await readReply(response), maxBytes, true);
    if (!Array.isArray(values) || values.length !== count) throw Error('Invalid RPC reply');
    return values;
  }

  async dispose() {
    if (!this.#stub) return;
    this.#stub = undefined;
    this.#bindings = undefined;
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
    this.#loader = createLoader({
      ...options,
      policy: (_site, key) => this.#handles.get(key)?.policy ?? {},
    });
  }

  get engine() { return this.#loader.engine; }

  async ready() {
    await this.#loader.ready();
  }

  snapshot() {
    return this.#loader.snapshot();
  }

  async create({ source, name, limits = {}, fresh = false, capabilities }) {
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
    const isolate = new Isolate(stub, bindingsFor(capabilities), () => {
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
