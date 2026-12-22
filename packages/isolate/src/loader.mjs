import { checkBinary, identity, resolveExecutable, supportsPackagedWorkerd } from './executable.mjs';
import { timed, stream } from './response.mjs';
import { RuntimeProcess } from './process.mjs';
import { uid } from './broker.mjs';
import { Loader, integer, busy } from './loader-base.mjs';
import { NodeWorkerLoader } from './node-loader.mjs';
export { NodeWorkerLoader };
export { capability } from './capability.mjs';

export function resolveEngine(engine = 'workerd') {
  if (engine === 'node' || engine === 'workerd') return engine;
  if (engine !== 'auto') throw TypeError('Expected workerd, node or auto for engine');
  // Explicit configuration (including incomplete overrides) always goes through verification.
  if (process.env.MOSETTA_WORKERD_BINARY !== undefined || process.env.MOSETTA_WORKERD_SHA256 !== undefined)
    return 'workerd';
  return supportsPackagedWorkerd() ? 'workerd' : 'node';
}

export function createLoader(options = {}) {
  const override = options.binary !== undefined || options.sha256 !== undefined;
  const engine = options.engine === 'auto' && override ? 'workerd' : resolveEngine(options.engine);
  return engine === 'node' ? new NodeWorkerLoader(options) : new WorkerdLoader(options);
}

function codeRecord(source) {
  return { source, id: uid(), users: 0, scope: new Set() };
}

function warmCount(slot) {
  return slot.cache.size + slot.overlaps.size;
}

export class WorkerdLoader extends Loader {
  #executable;
  slots = [];
  get engine() { return 'workerd'; }
  constructor(options = {}) {
    super(options);
    this.#executable = resolveExecutable(options.binary, options.sha256);
  }
  async ready() {
    if (this.closed) throw Error('Loader disposed');
    const slot = this.acquire('', true, {});
    if (!slot) throw Error('Worker capacity unavailable');
    await slot.ready;
  }
  get activeCapabilityCount() {
    return this.slots.reduce((n, s) => n + s.runtime.broker.grants.size, 0);
  }
  get warmIsolateCount() {
    return this.slots.reduce((n, s) => n + warmCount(s), 0);
  }
  warmIsolateKeys() {
    return this.slots.flatMap((s) => [...s.cache.keys(), ...s.overlaps.keys()]);
  }
  snapshot() {
    return {
      ...this.stats,
      active: this.calls.size,
      grants: this.activeCapabilityCount,
      warm: this.warmIsolateCount,
      workers: this.slots.map((s) => ({
        pid: s.runtime.child?.pid,
        active: s.active,
        keys: warmCount(s),
        cpuMs: s.cpuMs,
        startupCpuMs: s.runtime.options.startupCpuMs,
        memoryMb: s.memoryMb,
      })),
    };
  }
  forget(name) {
    // Drop host references immediately. Count retired guest keys until the
    // process rotates, since Worker Loader has no per-key eviction primitive.
    for (const slot of this.slots) {
      if (slot.cache.delete(name)) slot.retired++;
      if (slot.overlaps.delete(name)) slot.retired++;
    }
  }
  // The runtime has no public named-worker eviction API. Replace only idle
  // processes, and never retry a request that could have committed an action.
  acquire(name, fresh, p, req) {
    const cpuMs = integer(p.cpuMs ?? this.cpuMs, 1, 3600000);
    const memoryMb = integer(p.memoryMb ?? this.memoryMb, 8, 3584);
    const startupCpuMs = integer(p.startupCpuMs ?? this.startupCpuMs, 1, 3600000);
    const group = JSON.stringify([cpuMs, startupCpuMs, memoryMb, p.group ?? 'shared']);
    // Retire a busy process without revoking in-flight grants or replaying writes.
    const retired = (s) => s.runtime.dead || s.admitted >= this.maxRequestsPerProcess;
    const live = this.slots.filter((s) => !retired(s) && s.group === group);
    const warm = fresh ? null : live.find((s) => s.cache.has(name));
    if (warm) {
      if (warm.active < this.maxActive) return warm;
      this.observe('warm-busy', req);
      return null;
    }
    const available = live
      .filter((s) => s.active < this.maxActive && (fresh || warmCount(s) + s.retired < this.maxWarm))
      .sort((a, b) => a.active - b.active || warmCount(a) - warmCount(b));
    if (available.length && (!available[0].active || this.slots.length >= this.maxProcesses)) return available[0];
    const full = this.slots.length >= this.maxProcesses;
    const prev = this.slots.filter((s) => !s.active && (full || retired(s)))
      .sort((a, b) => Number(retired(b)) - Number(retired(a)) || a.used - b.used)[0];
    if (full && !prev) {
      if (req) this.observe('pool-busy', req);
      return null;
    }
    if (prev) {
      this.slots.splice(this.slots.indexOf(prev), 1);
      this.stats.rotations++;
    }
    const runtime = new RuntimeProcess({
      cpuMs,
      startupCpuMs,
      memoryMb,
      binary: this.#executable.binary,
      debug: this.debug,
      bindingMethods: this.bindingMethods,
      flushBindings: this.flushBindings,
    });
    const slot = { runtime, group, cpuMs, memoryMb, cache: new Map(), overlaps: new Map(),
      retired: 0, active: 0, admitted: 0, used: Date.now() };
    this.slots.push(slot);
    slot.ready = (async () => {
      if (prev) {
        await prev.ready.catch(() => {});
        await prev.runtime.close();
      }
      this.verified ??= checkBinary(this.#executable);
      if ((await this.verified) !== (await identity(this.#executable)))
        throw Error('Runtime executable changed after verification');
      if (this.closed) throw Error('Closed');
      await runtime.open();
      this.stats.starts++;
      runtime.exit.then(() => {
        if (!runtime.closed && !this.closed) this.stats.crashes++;
      });
    })().catch(async (e) => {
      runtime.dead = true;
      await runtime.close();
      throw e;
    });
    return slot;
  }
  async invoke(name, factory, fresh, req, entry, props) {
    if (this.closed) throw Error('Loader disposed');
    req.signal.throwIfAborted();
    const site = this.siteOf(name),
      now = Date.now();
    const denied = this.checkCapacity(site, now, req, name);
    if (denied) return denied;
    const policy = this.policy(site, name, req);
    fresh ||= policy.fresh === true;
    const timeoutMs = integer(policy.timeoutMs ?? this.timeoutMs, 10, 3600000);
    const slot = this.acquire(name, fresh, policy, req);
    if (!slot) {
      this.stats.rejected++;
      return busy();
    }
    slot.admitted++;
    slot.active++;
    const broker = slot.runtime.broker;
    // The source request owns abort listeners needed until the end of the stream.
    const call = { site, request: req, abort: new AbortController() };
    this.calls.add(call);
    const ticket = uid(),
      caps = new Set();
    const signal = AbortSignal.any([req.signal, call.abort.signal]);
    const notify = (kind) => {
      // A diagnostic callback must never prevent revocation or interrupt a timer.
      try { this.onLimit?.(kind, name); } catch {}
    };
    const timer = setTimeout(() => {
      if (signal.aborted) return;
      call.abort.abort(new DOMException('Worker deadline', 'TimeoutError'));
      this.record(site, 'timeout');
      notify('timeout');
    }, timeoutMs);
    let code,
      failed = false,
      finished = false;
    const finish = (canceled = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      broker.invocations.delete(ticket);
      broker.revoke(caps);
      if (code && --code.users === 0) {
        broker.revoke(code.scope);
        broker.codes.delete(code.id);
        // A canceled worker may still be unwinding. Never rebind its outbound ID.
        if ((failed || canceled || signal.aborted) && slot.overlaps.get(name) === code) {
          slot.overlaps.delete(name);
          slot.retired++;
        }
      }
      this.calls.delete(call);
      slot.active--;
      slot.used = Date.now();
    };
    try {
      let pending = !fresh && slot.cache.get(name);
      if (!pending) {
        pending = Promise.resolve().then(factory).then(codeRecord);
        if (!fresh) {
          slot.cache.set(name, pending);
          pending.catch(() => {
            if (slot.cache.get(name) === pending) slot.cache.delete(name);
          });
        }
      }
      const [, loaded] = await timed(Promise.all([slot.ready, pending]), signal);
      signal.throwIfAborted();
      // A named worker's global outbound ID is fixed at creation. Each metered
      // call needs exclusive use of its own ID until the response reaches EOF.
      const limit = this.maxSubrequests;
      code = loaded;
      if (limit != null && loaded.users && loaded.source.globalOutbound !== null &&
          (loaded.source.globalOutbound || this.publicFetch)) {
        // The promise identity fences off forget() and replacement during startup.
        const eligible = !fresh && policy.warmOverlap === true && slot.cache.get(name) === pending;
        const spare = eligible && slot.overlaps.get(name);
        if (spare && !spare.users) {
          code = spare;
          this.observe('overlap-reuse', req);
        } else if (eligible && warmCount(slot) + slot.retired < this.maxWarm &&
            !this.slots.some(s => !s.runtime.dead && s.overlaps.has(name))) {
          // Another budget profile or a draining process may still own this key's spare.
          code = codeRecord(loaded.source);
          slot.overlaps.set(name, code);
          this.observe('overlap-new', req);
        } else {
          fresh = true;
          code = codeRecord(loaded.source);
          this.observe('overlap-fresh', req);
        }
      }
      if (code.users++ === 0) {
        let count = 0;
        broker.register(code, this.publicFetch, limit == null ? undefined : () => {
          if (++count <= limit) return;
          if (count === limit + 1) notify('subrequests');
          throw Error('Outbound request limit exceeded');
        });
      }
      broker.prepare(ticket, caps, { id: code.id, fresh, entry }, req, props);
      const result = await slot.runtime.request(ticket, req, signal);
      signal.throwIfAborted();
      failed = Boolean(result.outcome);
      if (['cpu', 'memory'].includes(result.outcome)) {
        this.record(site, result.outcome);
        notify(result.outcome);
      }
      if (!result.body) finish();
      if (result.payload !== undefined) return result;
      return new Response(result.body ? stream(result.body, signal, finish) : null, {
        status: result.status,
        headers: result.headers,
      });
    } catch (error) {
      finish(true);
      if (req.signal.aborted) throw req.signal.reason;
      if (this.closed) throw error;
      if (signal.aborted) {
        return new Response('Worker deadline', { status: 546, headers: { 'cache-control': 'no-store' } });
      }
      // Do not retry an interrupted request. An action may have already committed.
      if (slot.runtime.dead) {
        this.observe('crash', req);
        return busy();
      }
      throw error;
    }
  }
  async dispose() {
    if (this.closing) return this.closing;
    this.closed = true;
    for (const call of this.calls) call.abort.abort();
    this.closing = Promise.all(
      this.slots.map(async (s) => {
        await s.ready.catch(() => {});
        await s.runtime.close();
      })
    ).then(() => {
      this.slots = [];
      this.failures.clear();
    });
    return this.closing;
  }
}
