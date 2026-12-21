import { Worker } from 'node:worker_threads';
import { methodsFor } from './capability.mjs';
import { stream } from './response.mjs';
import { headersOf, unpack } from './wire.mjs';
import { failure, fromFailure, limitError, packet, post, respond, result } from './node-wire.mjs';

// Each graph needs its own module registry. Only immutable static authority
// survives reuse. Every request gets fresh method references and a random id.
export class NodeThread {
  stop = new AbortController();
  startup = Promise.withResolvers();
  calls = new Map();

  constructor(source, limits, loader) {
    const { mainModule, modules, env = {}, globalOutbound = loader.publicFetch } = source;
    if (!Object.hasOwn(modules, mainModule) || typeof modules[mainModule] !== 'string')
      throw Error('Expected a JavaScript main module');
    this.outbound = typeof globalOutbound === 'function' ? { fetch: globalOutbound } : globalOutbound;
    if (this.outbound != null && typeof this.outbound.fetch !== 'function') throw Error('Invalid outbound service');
    this.limits = limits;
    this.calls.set(null, { signal: this.stop.signal });
    this.worker = new Worker(new URL('./node-worker.mjs', import.meta.url), {
      execArgv: [], env: {},
      workerData: { mainModule, modules, env, limits, outbound: !!this.outbound },
      resourceLimits: {
        maxOldGenerationSizeMb: limits.memoryMb,
        maxYoungGenerationSizeMb: Math.max(4, Math.min(32, Math.floor(limits.memoryMb / 4))),
      },
    });
    this.worker.once('error', error => {
      const maxMemoryMb = limits.memoryMb;
      this.close(error.code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? limitError('MEMORY_LIMIT_EXCEEDED', 'Worker heap limit exceeded', 500, { maxMemoryMb }) : error);
    });
    this.worker.once('exit', code => this.close(Error('Worker exited with code ' + code)));
    this.worker.on('message', msg => this.receive(msg));
    this.monitor(null, limits.startupCpuMs);
  }

  // Sampling from the host can terminate an infinite loop. ELU is per thread,
  // so concurrent calls on that same thread also consume the sampled budget.
  monitor(id, maxCpuMs) {
    const start = this.worker.performance.eventLoopUtilization();
    const timer = setInterval(() => {
      const cpuMs = this.worker.performance.eventLoopUtilization(start).active;
      if (cpuMs > maxCpuMs)
        this.close(limitError('CPU_LIMIT_EXCEEDED', 'Worker CPU limit exceeded', 500, { cpuMs, maxCpuMs }));
    }, Math.min(50, Math.max(5, maxCpuMs))).unref();
    this.calls.get(id).timer = timer;
  }

  receive(msg) {
    const call = this.calls.get(msg.id);
    if (msg.type === 'ready') {
      clearInterval(this.calls.get(null)?.timer);
      this.calls.delete(null);
      if (msg.error) this.close(fromFailure(msg.error));
      else this.startup.resolve();
    } else if (msg.type === 'reply') {
      if (!call) return void msg.body?.cancel().catch(() => {});
      try { call.resolve(result(msg)); } catch (error) { call.reject(error); }
    } else if (msg.type === 'call') {
      void this.invoke(call, msg);
    }
  }

  async invoke(call, msg) {
    const { key, method, capId } = msg;
    const envelope = { type: 'result', capId };
    try {
      if (!call || call.signal.aborted) throw Error('Capability unavailable');
      const fn = key === null && method === 'fetch'
        ? this.outbound?.fetch.bind(this.outbound) : call.methods?.get(key)?.get(method);
      if (!fn) throw Error('Capability unavailable');
      const args = unpack(msg.args, 8 * 1024 * 1024);
      const value = method === 'fetch'
        ? await fn(new Request(args[0], { ...args[1], signal: call.signal, redirect: 'manual' }))
        : await fn(...args);
      if (call.signal.aborted || this.calls.get(msg.id) !== call) {
        if (value instanceof Response) await value.body?.cancel();
        return;
      }
      const body = value instanceof Response && value.body ? stream(value.body, call.signal, () => {}) : null;
      respond(this.worker, envelope, value, body);
    } catch (error) {
      if (!this.stop.signal.aborted) post(this.worker, { ...envelope, error: failure(error) });
    }
  }

  request(call, req, entry, props, loader) {
    const { id, signal } = call;
    const caps = [], data = [];
    call.methods = new Map();
    for (const [key, value] of Object.entries(props.bindings ?? {})) {
      const methods = methodsFor(value, loader.bindingMethods?.(key));
      if (!methods) data.push([key, value]);
      else {
        if (key === '__proto__') throw TypeError('Invalid capability binding');
        caps.push([key, [...methods.keys()], loader.flushBindings.includes(key)]);
        call.methods.set(key, methods);
      }
    }
    const meta = packet({ ...props, bindings: Object.fromEntries(data) }, 2 * 1024 * 1024);
    const pending = Promise.withResolvers();
    this.calls.set(id, Object.assign(call, pending));
    this.monitor(id, this.limits.cpuMs);
    const body = req.body instanceof ReadableStream ? stream(req.body, signal, () => {}) : req.body;
    post(this.worker, {
      type: 'request', id, entry, caps, props: meta,
      method: req.method, url: req.url, headers: headersOf(req.headers),
    }, body);
    return pending.promise;
  }

  release(id, aborted) {
    const call = this.calls.get(id);
    if (!call) return;
    clearInterval(call.timer);
    this.calls.delete(id);
    post(this.worker, { type: 'finish', id, aborted });
  }

  close(reason = Error('Worker closed')) {
    if (!this.closing) {
      this.closing = this.worker.terminate();
      for (const call of this.calls.values()) clearInterval(call.timer);
      this.calls.clear();
      this.startup.reject(reason);
      this.stop.abort(reason);
    }
    return this.closing;
  }
}
