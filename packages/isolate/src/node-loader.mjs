import { Loader, integer, busy } from './loader-base.mjs';
import { timed, stream } from './response.mjs';
import { NodeThread } from './node-thread.mjs';
import { limitError, resource } from './node-wire.mjs';

// Trusted development modules only. Each warm key has its own V8 heap and
// module hooks. worker_threads is not an OS boundary or a hostile-code sandbox.
export class NodeWorkerLoader extends Loader {
  warm = new Map();
  slots = new Set();
  closingThreads = new Set();
  get engine() { return 'node'; }

  constructor(options = {}) {
    super(options);
    if (options.binary !== undefined || options.sha256 !== undefined)
      throw TypeError('Binary overrides require the workerd engine');
    const { allowedNodeBuiltins = [], enforceProcessEnv = true, throwOnLimit = false } = options.node ?? {};
    if (!Array.isArray(allowedNodeBuiltins) || allowedNodeBuiltins.some(key => typeof key !== 'string' || !key.startsWith('node:')))
      throw TypeError('Expected an array of node: built-ins');
    this.node = { allowedNodeBuiltins: [...allowedNodeBuiltins], enforceProcessEnv };
    this.throwOnLimit = throwOnLimit;
    this.closeOnAbort = options.node?.closeOnAbort;
  }

  async ready() {
    if (this.closed) throw Error('Loader disposed');
  }
  get warmIsolateCount() { return this.warm.size; }
  warmIsolateKeys() { return [...this.warm.keys()]; }
  get activeCapabilityCount() {
    let count = 0;
    for (const call of this.calls) count += call.methods?.size ?? 0;
    return count;
  }
  snapshot() {
    return {
      ...this.stats, active: this.calls.size, grants: this.activeCapabilityCount, warm: this.warm.size,
      workers: [...this.slots].map(({ name, active, limits }) => ({
        active, keys: this.warm.has(name) ? 1 : 0,
        cpuMs: limits.cpuMs, startupCpuMs: limits.startupCpuMs, memoryMb: limits.memoryMb,
      })),
    };
  }
  forget(name) {
    const slot = this.warm.get(name);
    if (slot) this.retire(slot);
  }
  retire(slot) {
    if (this.warm.get(slot.name) === slot) this.warm.delete(slot.name);
    slot.retired = true;
    if (!slot.active) this.stop(slot);
  }
  stop(slot) {
    if (!this.slots.delete(slot) || !slot.thread) return;
    const closed = slot.thread.close();
    this.closingThreads.add(closed);
    closed.finally(() => this.closingThreads.delete(closed));
  }

  acquire(name, factory, fresh, policy) {
    const limits = {
      ...this.node, maxSubrequests: this.maxSubrequests ?? Infinity,
      cpuMs: integer(policy.cpuMs ?? this.cpuMs, 1, 3600000),
      startupCpuMs: integer(policy.startupCpuMs ?? this.startupCpuMs, 1, 3600000),
      memoryMb: integer(policy.memoryMb ?? this.memoryMb, 8, 3584),
    };
    const profile = JSON.stringify([limits.cpuMs, limits.startupCpuMs, limits.memoryMb, policy.group]);
    const current = !fresh && this.warm.get(name);
    if (current) {
      this.warm.delete(name);
      if (current.profile === profile && current.admitted < this.maxRequestsPerProcess) {
        this.warm.set(name, current);
        return current.active < this.maxActive ? current : null;
      }
      this.stats.rotations++;
      this.retire(current);
    }
    const slot = { name, limits, profile, retired: fresh, active: 0, admitted: 0 };
    this.slots.add(slot);
    if (!fresh) {
      this.warm.set(name, slot);
      if (this.warm.size > this.maxWarm * this.maxProcesses) {
        this.stats.rotations++;
        this.forget(this.warm.keys().next().value);
      }
    }
    slot.ready = Promise.resolve().then(factory).then(async source => {
      if (!this.slots.has(slot)) throw Error('Worker closed before startup');
      const thread = slot.thread = new NodeThread(source, limits, this);
      await thread.startup.promise;
      this.stats.starts++;
      thread.stop.signal.addEventListener('abort', () => {
        if (this.slots.has(slot)) {
          if (!resource.has(thread.stop.signal.reason?.code)) this.stats.crashes++;
          this.retire(slot);
        }
      }, { once: true });
      return thread;
    }).catch(error => {
      this.retire(slot);
      throw error;
    });
    return slot;
  }

  async invoke(name, factory, fresh, req, entry, props) {
    if (this.closed) throw Error('Loader disposed');
    req.signal.throwIfAborted();
    const site = this.siteOf(name);
    const denied = this.checkCapacity(site, Date.now());
    if (denied) return denied;
    const policy = this.policy(site, name, req);
    const maxWallMs = integer(policy.timeoutMs ?? this.timeoutMs, 10, 3600000);
    const slot = this.calls.size < this.maxProcesses * this.maxActive &&
      this.acquire(name, factory, fresh || policy.fresh === true, policy);
    if (!slot) {
      this.stats.rejected++;
      return busy();
    }
    slot.active++;
    slot.admitted++;
    const call = { site, id: crypto.randomUUID(), abort: new AbortController() };
    this.calls.add(call);
    const timer = setTimeout(() => {
      call.abort.abort(limitError('WALL_TIMEOUT', 'Worker deadline exceeded', 504, { maxWallMs }));
    }, maxWallMs);
    const finish = (error, canceled = false) => {
      if (!this.calls.delete(call)) return;
      clearTimeout(timer);
      slot.thread?.release(call.id, canceled || !!error);
      call.abort.abort();
      slot.active--;
      const kind = resource.get(error?.code);
      if (kind) {
        if (kind !== 'subrequests') this.record(site, kind);
        try { this.onLimit?.(kind, name); } catch {}
      }
      if (kind === 'timeout' || this.closed || (!slot.active && req.signal.aborted && !call.methods)) this.retire(slot);
      else if (slot.retired && !slot.active) this.stop(slot);
    };
    try {
      const pending = AbortSignal.any([req.signal, call.abort.signal]);
      const thread = await timed(slot.ready, pending);
      const signal = call.signal = AbortSignal.any([pending, thread.stop.signal]);
      signal.throwIfAborted();
      const response = await timed(thread.request(call, req, entry, props, this), signal);
      signal.throwIfAborted();
      if (!response.body) {
        finish();
        return response;
      }
      return new Response(stream(response.body, signal, canceled => finish(signal.reason, canceled), this.closeOnAbort), response);
    } catch (error) {
      finish(error);
      if (req.signal.aborted) throw req.signal.reason;
      const kind = resource.get(error?.code);
      if (kind && kind !== 'subrequests' && !this.throwOnLimit)
        return new Response(kind === 'timeout' ? 'Worker deadline' : 'Worker ' + kind, { status: 546, headers: { 'cache-control': 'no-store' } });
      throw error;
    }
  }

  async dispose() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.warm.clear();
    this.failures.clear();
    for (const call of this.calls) call.abort.abort();
    for (const slot of this.slots) this.stop(slot);
    this.closing = Promise.all([...this.closingThreads]).then(() => {});
    return this.closing;
  }
}
