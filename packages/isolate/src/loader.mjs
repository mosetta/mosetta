import { checkBinary, identity, resolveExecutable, supportsPackagedWorkerd } from './executable.mjs';
import { timed, stream } from './response.mjs';
import { RuntimeProcess } from './process.mjs';
import { canGrow, forget, generation, retiring, retireCode, selectSlot, warmCount } from './warm-pool.mjs';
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

export class WorkerdLoader extends Loader {
  #executable;
  #waiting = [];
  #siteWaitMs;
  slots = [];
  get engine() { return 'workerd'; }
  constructor(options = {}) {
    super(options);
    this.#siteWaitMs = integer(options.siteWaitMs ?? 0, 0, 120);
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
    return this.slots.flatMap(s => [...s.cache].flatMap(([key, entry]) => Array(1 + entry.spares.size).fill(key)));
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
    for (const slot of this.slots) forget(slot, name);
  }
  // The runtime has no public named-worker eviction API. Replace only idle
  // processes, and never retry a request that could have committed an action.
  acquire(name, fresh, p, req) {
    const cpuMs = integer(p.cpuMs ?? this.cpuMs, 1, 3600000);
    const memoryMb = integer(p.memoryMb ?? this.memoryMb, 8, 3584);
    const startupCpuMs = integer(p.startupCpuMs ?? this.startupCpuMs, 1, 3600000);
    const group = JSON.stringify([cpuMs, startupCpuMs, memoryMb, p.group ?? 'shared']);
    // Retire a busy process without revoking in-flight grants or replaying writes.
    const retired = s => retiring(this, s);
    const live = this.slots.filter(s => !retired(s) && s.group === group);
    const chosen = selectSlot(this, live, name, fresh, p);
    if (chosen !== undefined) {
      if (!chosen) this.observe('warm-busy', req);
      return chosen;
    }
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
    const slot = { runtime, group, cpuMs, memoryMb, cache: new Map(),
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
  // Pending callers have no factory, slot, code or capability reservation.
  // A wake-up is only a hint. Recheck capacity after the continuation runs.
  #waitForSite(site, signal, limit) {
    if (this.#waiting.length >= 16 || this.#waiting.filter(row => row.site === site).length >= 4) return;
    if (this.calls.size < this.perSite || [...this.calls].filter(call => call.site === site).length < this.perSite) return;
    if (this.failures.get(site)?.until > Date.now()) return;
    const { promise, resolve } = Promise.withResolvers();
    const start = performance.now();
    const finish = granted => {
      const index = this.#waiting.indexOf(row);
      if (index < 0) return;
      this.#waiting.splice(index, 1);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(granted ? start : null);
    };
    const cancel = () => finish(false);
    const row = { site, wake: () => finish(true), cancel };
    const timer = setTimeout(cancel, limit);
    this.#waiting.push(row);
    signal.addEventListener('abort', cancel, { once: true });
    return promise;
  }
  async invoke(name, factory, fresh, req, entry, props) {
    if (this.closed) throw Error('Loader disposed');
    req.signal.throwIfAborted();
    const site = this.siteOf(name);
    let elapsed = 0, expired = false, policy;
    if (this.#siteWaitMs && !fresh && this.calls.size >= this.perSite) {
      policy = this.policy(site, name, req);
      if (policy.warmOverlap === true && !policy.fresh) {
        const limit = Math.min(this.#siteWaitMs, integer(policy.timeoutMs ?? this.timeoutMs, 10, 3600000));
        const pending = this.#waitForSite(site, req.signal, limit);
        if (pending) {
          const start = await pending;
          req.signal.throwIfAborted();
          if (this.closed) throw Error('Loader disposed');
          elapsed = start === null ? limit : Math.ceil(performance.now() - start);
          expired = elapsed >= limit;
        }
      }
    }
    const denied = this.checkCapacity(site, Date.now(), req, name, expired);
    if (denied) return denied;
    policy ??= this.policy(site, name, req);
    fresh ||= policy.fresh === true;
    const timeoutMs = integer(policy.timeoutMs ?? this.timeoutMs, 10, 3600000) - elapsed;
    const selected = this.acquire(name, fresh, policy, req);
    if (!selected) {
      this.stats.rejected++;
      return busy();
    }
    const slot = selected.oneShot ?? selected;
    if (selected.oneShot) {
      fresh = true;
      this.observe('overlap-fresh', req);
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
    const cached = generation(slot, name, factory, fresh);
    let reserved = true;
    // Ordinary named workers keep application state across a reader disconnect.
    // Only generations opted into the metered copy pool retire interrupted IDs.
    if (policy.warmOverlap === true) cached.pooled = true;
    let exclusive = false;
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
        if (exclusive && cached.pooled && (failed || canceled || signal.aborted)) retireCode(slot, name, cached, code);
      }
      if (reserved) cached.active--;
      this.calls.delete(call);
      slot.active--;
      slot.used = Date.now();
      this.#waiting.find(row => row.site === site)?.wake();
    };
    try {
      const [, source] = await timed(Promise.all([slot.ready, cached.source]), signal);
      signal.throwIfAborted();
      const limit = this.maxSubrequests;
      exclusive = limit != null && source.globalOutbound !== null && Boolean(source.globalOutbound || this.publicFetch);
      code = cached.primary ??= codeRecord(source);
      if (exclusive && (code.users || code.retired)) {
        const eligible = !fresh && policy.warmOverlap === true && slot.cache.get(name) === cached;
        const spare = eligible && [...cached.spares].find(item => !item.users);
        if (spare) {
          code = spare;
          this.observe('overlap-reuse', req);
        } else if (eligible && canGrow(this, slot, name)) {
          code = codeRecord(source);
          cached.spares.add(code);
          this.observe('overlap-new', req);
        } else {
          // A one-shot call still occupies its process and site until EOF. It
          // no longer needs a reservation on this named generation, though.
          reserved = false;
          cached.active--;
          fresh = true;
          code = codeRecord(source);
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
    for (const row of [...this.#waiting]) row.cancel();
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
