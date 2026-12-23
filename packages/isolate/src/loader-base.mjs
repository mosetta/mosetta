import { legacyBindingMethods } from './legacy.mjs';

export function integer(v, min, max) {
  if (!Number.isSafeInteger(v) || v < min || v > max) throw RangeError('Resource setting out of range');
  return v;
}
export function busy(seconds = 1) {
  return new Response('Worker capacity unavailable', {
    status: 503,
    headers: { 'retry-after': String(seconds), 'cache-control': 'no-store' },
  });
}

export class Loader {
  calls = new Set();
  failures = new Map();
  stats = { starts: 0, rotations: 0, rejected: 0, cpu: 0, memory: 0, timeout: 0, crashes: 0 };
  constructor({
    processes = 2,
    maxWarm = 8,
    maxActive = 16,
    perSite = 8,
    cpuMs = 750,
    startupCpuMs = 2500,
    memoryMb = 128,
    timeoutMs = 60000,
    maxRequestsPerProcess,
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
    this.maxRequestsPerProcess = maxRequestsPerProcess == null
      ? Infinity : integer(maxRequestsPerProcess, 1, Number.MAX_SAFE_INTEGER);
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
  setPublicFetch(transport) {
    if (this.publicFetch || this.calls.size || this.warmIsolateCount) throw Error('Public transport is already in use');
    this.publicFetch = { fetch: transport };
  }
  get(name, factory) {
    if (!name || typeof name !== 'string') throw TypeError('Expected non-empty worker name');
    return this.stub(name, factory, false);
  }
  load(code) {
    return this.stub('once:' + crypto.randomUUID(), () => code, true);
  }
  stub(name, factory, fresh) {
    return {
      getEntrypoint: (entry, options) => ({
        fetch: (req) => this.invoke(name, factory, fresh, req, entry, options?.props ?? {}),
      }),
    };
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
  // Diagnostics are host-only. A request is never retained or sent to a shared log.
  #decisions = new WeakMap();
  observe(kind, request) {
    if (request) this.#decisions.set(request, kind);
  }
  takeAdmission(request) {
    const kind = this.#decisions.get(request);
    this.#decisions.delete(request);
    return kind;
  }
  checkCapacity(site, now, request, name, expired = false) {
    for (const [k, v] of this.failures) if (v.until <= now && !(v.hits.at(-1) > now - 60000)) this.failures.delete(k);
    const until = this.failures.get(site)?.until;
    if (until > now || expired || [...this.calls].filter(call => call.site === site).length >= this.perSite) {
      this.observe(until > now ? 'cooldown' : name?.startsWith('sys:') ? 'system-busy' : 'site-busy', request);
      this.stats.rejected++;
      return busy(until > now ? Math.ceil((until - now) / 1000) : 1);
    }
  }
  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}
