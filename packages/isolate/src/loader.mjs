import { resolve } from 'node:path';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { RuntimeProcess } from './process.mjs';
import { uid } from './broker.mjs';
import { legacyBindingMethods } from './legacy.mjs';
export { capability } from './capability.mjs';

// A digest pins the operator-supplied executable. Reject unmodified workerd
// even when its own digest was accidentally configured as an approved build.
async function identity(path) {
  const { dev, ino, size, ctimeNs, mtimeNs } = await stat(path, { bigint: true });
  return [dev, ino, size, ctimeNs, mtimeNs].join('/');
}
async function checkBinary(path, expected) {
  const fileIdentity = await identity(path);
  const hash = createHash('sha256');
  const marker = Buffer.from('MOSETTA_CPU_LIMIT request used_us=');
  const startupMarker = Buffer.from('MOSETTA_STARTUP_CPU_MS');
  let tail = Buffer.alloc(0),
    hasMarker = false,
    hasStartup = false;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    if (!hasMarker || !hasStartup) {
      const combined = Buffer.concat([tail, chunk]);
      hasMarker ||= combined.includes(marker);
      hasStartup ||= combined.includes(startupMarker);
      tail = combined.subarray(-marker.length);
    }
  }
  if (hash.digest('hex') !== expected || !hasMarker || !hasStartup)
    throw Error('Expected the pinned workerd binary with CPU accounting');
  return fileIdentity;
}
function integer(v, min, max) {
  if (!Number.isSafeInteger(v) || v < min || v > max) throw RangeError('Resource setting out of range');
  return v;
}
function busy(seconds = 1) {
  return new Response('Worker capacity unavailable', {
    status: 503,
    headers: { 'retry-after': String(seconds), 'cache-control': 'no-store' },
  });
}
function timed(p, signal) {
  signal.throwIfAborted();
  return new Promise((ok, fail) => {
    const abort = () => fail(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(p)
      .then(ok, fail)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
function stream(body, signal, finish) {
  const reader = body.getReader();
  let end;
  const abort = () => {
    end.error(signal.reason);
    reader.cancel(signal.reason).catch(() => {});
    finish();
  };
  return new ReadableStream(
    {
      start(c) {
        end = c;
        signal.addEventListener('abort', abort, { once: true });
      },
      async pull(c) {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (!done) return c.enqueue(value);
          signal.removeEventListener('abort', abort);
          c.close();
          finish();
        } catch (e) {
          signal.removeEventListener('abort', abort);
          c.error(e);
          finish();
        }
      },
      cancel(reason) {
        signal.removeEventListener('abort', abort);
        finish();
        return reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 }
  );
}

export class WorkerdLoader {
  slots = [];
  calls = new Set();
  failures = new Map();
  stats = { starts: 0, rotations: 0, rejected: 0, cpu: 0, memory: 0, timeout: 0, crashes: 0 };
  constructor({
    binary,
    sha256,
    processes = 2,
    maxWarm = 8,
    maxActive = 16,
    perSite = 8,
    cpuMs = 750,
    startupCpuMs = 2500,
    memoryMb = 128,
    timeoutMs = 60000,
    maxSubrequests,
    onLimit,
    policy = () => ({}),
    siteOf = (name) => name,
    bindingMethods,
    flushBindings = [],
    bindingType,
    cooldownMs = 30000,
    debug = false,
    threshold = 2,
  } = {}) {
    if (!binary || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('A workerd path and SHA-256 digest are required');
    this.binary = resolve(binary);
    this.sha256 = sha256;
    this.debug = debug;
    this.maxProcesses = integer(processes, 1, 128);
    this.maxWarm = integer(maxWarm, 1, 1024);
    this.maxActive = integer(maxActive, 1, 1024);
    this.perSite = integer(perSite, 1, 1024);
    this.cpuMs = integer(cpuMs, 1, 3600000);
    this.startupCpuMs = integer(startupCpuMs, 1, 3600000);
    this.memoryMb = integer(memoryMb, 8, 3584);
    this.timeoutMs = integer(timeoutMs, 10, 3600000);
    this.cooldownMs = integer(cooldownMs, 10, 3600000);
    this.threshold = integer(threshold, 1, 1000);
    this.maxSubrequests = maxSubrequests == null ? undefined : integer(maxSubrequests, 0, 1000000);
    if (onLimit != null && typeof onLimit !== 'function') throw TypeError('Expected a limit callback');
    this.onLimit = onLimit;
    this.policy = policy;
    this.siteOf = siteOf;
    if (bindingMethods && bindingType) throw TypeError('Choose a single binding policy');
    this.bindingMethods = bindingType ? legacyBindingMethods(bindingType) : bindingMethods;
    if (!Array.isArray(flushBindings) || flushBindings.some((key) => typeof key !== 'string' || !key))
      throw TypeError('Expected notification binding names');
    this.flushBindings = [...flushBindings];
  }
  async ready() {
    if (this.closed) throw Error('Loader disposed');
    const slot = this.acquire('', true, {});
    if (!slot) throw Error('Worker capacity unavailable');
    await slot.ready;
  }
  setPublicFetch(transport) {
    if (this.publicFetch || this.calls.size || this.warmIsolateCount) throw Error('Public transport is already in use');
    this.publicFetch = { fetch: transport };
  }
  get activeCapabilityCount() {
    return this.slots.reduce((n, s) => n + s.runtime.broker.grants.size, 0);
  }
  get warmIsolateCount() {
    return this.slots.reduce((n, s) => n + s.cache.size, 0);
  }
  warmIsolateKeys() {
    return this.slots.flatMap((s) => Array.from(s.cache.keys()));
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
        keys: s.cache.size,
        cpuMs: s.cpuMs,
        startupCpuMs: s.runtime.options.startupCpuMs,
        memoryMb: s.memoryMb,
      })),
    };
  }
  get(name, factory) {
    if (!name || typeof name !== 'string') throw TypeError('Expected non-empty worker name');
    return this.stub(name, factory, false);
  }
  forget(name) {
    // Drop host references immediately. Count retired guest keys until the
    // process rotates, since Worker Loader has no per-key eviction primitive.
    for (const slot of this.slots) if (slot.cache.delete(name)) slot.retired++;
  }
  load(code) {
    return this.stub('once:' + uid(), () => code, true);
  }
  stub(name, factory, fresh) {
    return {
      getEntrypoint: (entry, options) => ({
        fetch: (req) => this.invoke(name, factory, fresh, req, entry, options?.props ?? {}),
      }),
    };
  }
  // The runtime has no public named-worker eviction API. Replace only idle
  // processes, and never retry a request that could have committed an action.
  acquire(name, fresh, p) {
    const cpuMs = integer(p.cpuMs ?? this.cpuMs, 1, 3600000);
    const memoryMb = integer(p.memoryMb ?? this.memoryMb, 8, 3584);
    const startupCpuMs = integer(p.startupCpuMs ?? this.startupCpuMs, 1, 3600000);
    const group = JSON.stringify([cpuMs, startupCpuMs, memoryMb, p.group ?? 'shared']);
    const live = this.slots.filter((s) => !s.runtime.dead && s.group === group);
    const warm = fresh ? null : live.find((s) => s.cache.has(name));
    if (warm) return warm.active < this.maxActive ? warm : null;
    const available = live
      .filter((s) => s.active < this.maxActive && (fresh || s.cache.size + s.retired < this.maxWarm))
      .sort((a, b) => a.active - b.active || a.cache.size - b.cache.size);
    if (available.length && (!available[0].active || this.slots.length >= this.maxProcesses)) return available[0];
    let prev;
    if (this.slots.length >= this.maxProcesses) {
      prev = this.slots
        .filter((s) => !s.active)
        .sort((a, b) => Number(b.runtime.dead) - Number(a.runtime.dead) || a.used - b.used)[0];
      if (!prev) return null;
      this.slots.splice(this.slots.indexOf(prev), 1);
      this.stats.rotations++;
    }
    const runtime = new RuntimeProcess({
      cpuMs,
      startupCpuMs,
      memoryMb,
      binary: this.binary,
      debug: this.debug,
      bindingMethods: this.bindingMethods,
      flushBindings: this.flushBindings,
    });
    const slot = { runtime, group, cpuMs, memoryMb, cache: new Map(), retired: 0, active: 0, used: Date.now() };
    this.slots.push(slot);
    slot.ready = (async () => {
      if (prev) {
        await prev.ready.catch(() => {});
        await prev.runtime.close();
      }
      this.verified ??= checkBinary(this.binary, this.sha256);
      if ((await this.verified) !== (await identity(this.binary)))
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
  record(site, kind) {
    const now = Date.now();
    this.stats[kind]++;
    const f = this.failures.get(site) ?? { hits: [], until: 0 };
    f.hits = f.hits.filter((at) => at > now - 60000);
    f.hits.push(now);
    if (f.hits.length >= this.threshold) {
      f.until = now + this.cooldownMs;
      f.hits = [];
    }
    this.failures.set(site, f);
  }
  async invoke(name, factory, fresh, req, entry, props) {
    if (this.closed) throw Error('Loader disposed');
    req.signal.throwIfAborted();
    const site = this.siteOf(name),
      now = Date.now();
    for (const [k, v] of this.failures) if (v.until <= now && !(v.hits.at(-1) > now - 60000)) this.failures.delete(k);
    const policy = this.policy(site, name, req);
    fresh ||= policy.fresh === true;
    const timeoutMs = integer(policy.timeoutMs ?? this.timeoutMs, 10, 3600000);
    const until = this.failures.get(site)?.until;
    const slot =
      until > now || [...this.calls].filter((c) => c.site === site).length >= this.perSite
        ? null
        : this.acquire(name, fresh, policy);
    if (!slot) {
      this.stats.rejected++;
      return busy(until > now ? Math.ceil((until - now) / 1000) : 1);
    }
    slot.active++;
    const broker = slot.runtime.broker;
    const call = { site, abort: new AbortController() };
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
      finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      broker.invocations.delete(ticket);
      broker.revoke(caps);
      if (code && --code.users === 0) {
        broker.revoke(code.scope);
        broker.codes.delete(code.id);
      }
      this.calls.delete(call);
      slot.active--;
      slot.used = Date.now();
    };
    try {
      let pending = !fresh && slot.cache.get(name);
      if (!pending) {
        pending = Promise.resolve()
          .then(factory)
          .then((source) => ({ source, id: uid(), users: 0, scope: new Set() }));
        if (!fresh) {
          slot.cache.set(name, pending);
          pending.catch(() => {
            if (slot.cache.get(name) === pending) slot.cache.delete(name);
          });
        }
      }
      const [, loaded] = await timed(Promise.all([slot.ready, pending]), signal);
      signal.throwIfAborted();
      // A named worker's global outbound service is fixed at creation. Keep
      // the hot key for sequential calls and give overlapping metered calls
      // private, uncached instances so they never share a request budget.
      const limit = this.maxSubrequests;
      code = loaded;
      if (limit != null && loaded.users && loaded.source.globalOutbound !== null &&
          (loaded.source.globalOutbound || this.publicFetch)) {
        fresh = true;
        code = { source: loaded.source, id: uid(), users: 0, scope: new Set() };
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
      finish();
      if (req.signal.aborted) throw req.signal.reason;
      if (this.closed) throw error;
      if (signal.aborted) {
        return new Response('Worker deadline', { status: 546, headers: { 'cache-control': 'no-store' } });
      }
      // Do not retry an interrupted request. An action may have already committed.
      if (slot.runtime.dead) return busy();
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
  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}
