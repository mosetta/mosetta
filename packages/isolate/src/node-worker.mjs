import { parentPort as port, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { ISOLATE_SCHEME } from './node-modules.mjs';
import { failure, limitError, packet, post, requests, respond, result } from './node-wire.mjs';
import { headersOf, unpack } from './wire.mjs';
import { collect } from './rpc.mjs';

const active = new Map();
const pending = new Map();
let capId = 0;
let module;

// Use actual thread CPU time when available. Starting at the guest boundary
// excludes Node bootstrap, transport setup and time descheduled by the OS.
function begin(id) {
  const usage = process.threadCpuUsage?.();
  const start = usage ?? performance.eventLoopUtilization();
  post(port, { type: 'running', id, usage });
  return () => {
    if (!usage) return performance.eventLoopUtilization(start).active;
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000;
  };
}

function rpc(id, key, method, args) {
  if (!active.has(id)) return Promise.reject(Error('Capability unavailable'));
  const envelope = { type: 'call', id, capId: ++capId, key, method, args: packet(args, 8 * 1024 * 1024) };
  const request = Promise.withResolvers();
  pending.set(capId, { ...request, id });
  post(port, envelope);
  return request.promise;
}

async function remoteFetch(id, key, input, init) {
  const req = input instanceof Request && !init ? input : new Request(input, init);
  const options = { method: req.method, headers: headersOf(req.headers) };
  if (req.body) options.body = await collect(req.body, 4 * 1024 * 1024, 'Outbound body limit');
  return rpc(id, key, 'fetch', [req.url, options]);
}

Object.defineProperty(globalThis, 'fetch', {
  configurable: false, writable: false,
  async value(input, init) {
    if (!workerData.outbound) throw Error('Outbound fetch is not permitted for this isolate');
    const state = requests.getStore();
    if (!state) throw Error('Outbound fetch is not permitted outside a request');
    const maxSubrequests = workerData.limits.maxSubrequests;
    if (++state.subrequests > maxSubrequests)
      throw limitError('SUBREQUEST_LIMIT_EXCEEDED', 'Outbound request limit exceeded', 500, { maxSubrequests });
    return remoteFetch(state.id, null, input, init);
  },
});

function grant(state, [key, methods, flush]) {
  const call = (method, args) => {
    const invoked = method === 'fetch' ? remoteFetch(state.id, key, ...args) : rpc(state.id, key, method, args);
    if (flush) {
      state.notifications.add(invoked);
      const done = () => state.notifications.delete(invoked);
      invoked.then(done, done);
    }
    return invoked;
  };
  return Object.fromEntries(methods.map(method => [method, (...args) => call(method, args)]));
}

function scope(id) {
  const state = { id, controller: new AbortController(), notifications: new Set(), subrequests: 0 };
  active.set(id, state);
  return state;
}

function finish(id, aborted) {
  const state = active.get(id);
  active.delete(id);
  if (aborted) state?.controller.abort();
  for (const [key, call] of pending) {
    if (call.id !== id) continue;
    pending.delete(key);
    call.reject(Error('Capability unavailable'));
  }
}

function handler(entry) {
  const target = entry == null ? module.default ?? module : module[entry];
  if (typeof target?.fetch === 'function') return target.fetch.bind(target);
  if (typeof target === 'function') return target;
  if (entry == null && typeof module.fetch === 'function') return module.fetch;
  throw Error('Expected a Worker fetch handler');
}

async function run(msg) {
  const { id, entry, url, method, headers, body, caps } = msg;
  const state = scope(id);
  try {
    await requests.run(state, async () => {
      const props = unpack(msg.props);
      for (const cap of caps) props.bindings[cap[0]] = grant(state, cap);
      const request = state.request = new Request(url, { method, headers, body, duplex: 'half', signal: state.controller.signal, redirect: 'manual' });
      const ctx = { props, waitUntil(task) { Promise.resolve(task).catch(() => {}); } };
      const elapsed = begin(id);
      const response = await handler(entry)(request, workerData.env, ctx);
      if (!(response instanceof Response)) throw Error('Expected a Response');
      if (state.notifications.size) await Promise.allSettled([...state.notifications]);
      const cpuMs = elapsed();
      const maxCpuMs = workerData.limits.cpuMs;
      if (cpuMs > maxCpuMs) throw limitError('CPU_LIMIT_EXCEEDED', 'Request CPU limit exceeded', 500, { cpuMs, maxCpuMs });
      if (state.violation && response.status >= 500) throw state.violation;
      if (active.has(id)) respond(port, { type: 'reply', id }, response);
      else await response.body?.cancel();
    });
  } catch (error) {
    post(port, { type: 'reply', id, error: failure(state.violation ?? error) });
  }
}

port.on('message', msg => {
  if (msg.type === 'request') return void run(msg);
  if (msg.type === 'finish') {
    finish(msg.id, msg.aborted);
    if (msg.aborted) post(port, { type: 'canceled', id: msg.id });
    return;
  }
  if (msg.type === 'result') {
    const call = pending.get(msg.capId);
    if (!call) return void msg.body?.cancel().catch(() => {});
    pending.delete(msg.capId);
    try { call.resolve(result(msg)); } catch (error) { call.reject(error); }
  }
});

try {
  const state = scope(null);
  const elapsed = begin(null);
  module = await requests.run(state, () => import(ISOLATE_SCHEME + workerData.mainModule));
  const cpuMs = elapsed();
  const maxCpuMs = workerData.limits.startupCpuMs;
  if (cpuMs > maxCpuMs) throw limitError('CPU_LIMIT_EXCEEDED', 'Module CPU limit exceeded', 500, { cpuMs, maxCpuMs });
  post(port, { type: 'ready' });
} catch (error) {
  post(port, { type: 'ready', error: failure(error) });
} finally {
  finish(null, false);
}
