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
  cancelTimers = new Map();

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
  }

  // The host can terminate a tight loop even when worker timers cannot run.
  // Concurrent invocations on the same thread share its CPU counter.
  monitor(call, { id, usage }) {
    const maxCpuMs = id === null ? this.limits.startupCpuMs : this.limits.cpuMs;
    const start = this.worker.performance.eventLoopUtilization();
    let measuring = false;
    call.timer = setInterval(async () => {
      if (measuring) return;
      measuring = true;
      try {
        let cpuMs;
        if (usage && this.worker.cpuUsage) {
          const { user, system } = await this.worker.cpuUsage(usage);
          cpuMs = (user + system) / 1000;
        } else cpuMs = this.worker.performance.eventLoopUtilization(start).active;
        if (this.calls.has(id) && cpuMs > maxCpuMs)
          this.close(limitError('CPU_LIMIT_EXCEEDED', 'Worker CPU limit exceeded', 500, { cpuMs, maxCpuMs }));
      } catch (error) {
        if (this.calls.has(id)) this.close(error);
      } finally {
        measuring = false;
      }
    }, Math.min(50, Math.max(5, maxCpuMs))).unref();
  }

  receive(msg) {
    const call = this.calls.get(msg.id);
    if (msg.type === 'canceled') {
      clearTimeout(this.cancelTimers.get(msg.id));
      this.cancelTimers.delete(msg.id);
      return;
    }
    if (msg.type === 'running' && call) return this.monitor(call, msg);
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
    // Keep a responsive warm graph alive so user cancellation handlers can
    // finish. A synchronous loop cannot acknowledge cancellation, so reap it.
    if (aborted) this.cancelTimers.set(id, setTimeout(() => {
      this.close(Error('Worker did not acknowledge cancellation'));
    }, 1000).unref());
    post(this.worker, { type: 'finish', id, aborted });
  }

  close(reason = Error('Worker closed')) {
    if (!this.closing) {
      this.closing = this.worker.terminate();
      for (const call of this.calls.values()) clearInterval(call.timer);
      this.calls.clear();
      for (const timer of this.cancelTimers.values()) clearTimeout(timer);
      this.cancelTimers.clear();
      this.startup.reject(reason);
      this.stop.abort(reason);
    }
    return this.closing;
  }
}
