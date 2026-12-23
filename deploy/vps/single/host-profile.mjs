import { channel } from 'node:diagnostics_channel';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, stat, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Keep only numeric positions from the locally built host. Never copy frame
// names, module URLs, source, arguments, errors or the raw inspector profile.
function category(frame) {
  const { url, functionName, lineNumber, columnNumber } = frame;
  if (url === import.meta.url && Number.isInteger(lineNumber) && Number.isInteger(columnNumber)) {
    return 'host:' + (lineNumber + 1) + ':' + (columnNumber + 1);
  }
  if (!url) {
    if (functionName === '(idle)') return 'idle';
    if (functionName === '(garbage collector)') return 'gc';
    if (functionName === '(program)') return 'program';
    return 'native';
  }
  if (url.endsWith('/opt/mosetta/collector.mjs')) return 'collector';
  if (url.includes('/@mosetta/isolate/src/')) return 'isolate';
  if (url.includes('/@mosetta/node-host/src/')) return 'node-host';
  if (!url.startsWith('node:')) return 'other';
  for (const name of ['undici', 'crypto', 'http', 'stream', 'async', 'buffer', 'encoding', 'url', 'net', 'events']) {
    if (url.includes(name)) return 'node:' + name;
  }
  return 'node:other';
}

// A sample contributes to exactly one leaf and its nearest application frame.
// This accounts for native calls charged to the synchronous caller in V8.
export function aggregate(profile) {
  const frames = new Map(), parent = new Map(), leaf = new Map(), caller = new Map();
  for (const node of profile.nodes) {
    frames.set(node.id, category(node.callFrame));
    for (const child of node.children ?? []) parent.set(child, node.id);
  }
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const id of profile.samples) {
    const key = frames.get(id) ?? 'other';
    count(leaf, key);
    let anchor = key;
    for (let at = id; at !== undefined; at = parent.get(at)) {
      const name = frames.get(at);
      if (name?.startsWith('host:') || ['isolate', 'node-host', 'collector'].includes(name)) {
        anchor = name;
        break;
      }
    }
    count(caller, anchor);
  }
  const top = map => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, 256));
  return { samples: profile.samples.length, leaf: top(leaf), caller: top(caller) };
}

// Only fixed metric names and numbers survive a capture. Keep a bounded
// sample for interval percentiles and count every completion separately.
function observeQueues(origin) {
  const delayMonitor = monitorEventLoopDelay({ resolution: 10 });
  const series = [];
  const entries = new Map();
  let assisted = 0;
  function append(key, ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    let e = entries.get(key);
    if (!e) entries.set(key, e = { count: 0, total: 0, max: 0, times: [] });
    e.count++;
    e.total += ms;
    e.max = Math.max(e.max, ms);
    if (e.times.length < 4096) e.times.push(ms);
  }
  // Only during an operator capture. A procfs stat needs the shared libuv
  // pool and a turn on the JS loop, but does not read the database volume.
  // Keep at most one outstanding sample even during a long storage stall.
  let pending = false;
  function probe() {
    if (pending || process.platform !== 'linux') return;
    pending = true;
    const start = performance.now();
    stat('/proc/self', error => {
      pending = false;
      if (!error) append('host.poolRoundTrip', performance.now() - start);
    });
  }
  const subscriptions = [];
  function watch(topic, kinds, prefix) {
    const bus = channel(topic);
    const take = (sample) => {
      if (!kinds.includes(sample?.kind)) return;
      append(prefix + sample.kind, sample.ms);
      if (topic === 'mosetta.vps.lookup' && sample.assisting === true) assisted++;
    };
    bus.subscribe(take);
    subscriptions.push(() => bus.unsubscribe(take));
  }
  watch('mosetta.sql.statement', ['registry', 'registrySession', 'project', 'projectSession', 'projectCommit'], 'sql.');
  watch('mosetta.vps.lookup', ['browser', 'manifest', 'permission', 'project'], 'wait.');
  watch('mosetta.vps.session', ['reader', 'writer'], 'slot.');
  watch('mosetta.vps.window', ['entered', 'overflow', 'expired', 'released', 'paced', 'resumed', 'spill', 'pacedSite', 'pacedAction'], 'window.');
  watch('mosetta.isolate.transport', ['prepare', 'inline', 'separate'], 'worker.');
  // Aggregate only known labels. SQL attempts and final platform 503s are separate counts.
  const denied = channel('mosetta.vps.failure');
  const kinds = new Set(['lookupExpired', 'lookupFull', 'readerExpired', 'readerFull', 'writerFull']);
  for (const verb of ['get', 'post', 'other']) {
    for (const phase of ['beforeIdentity', 'beforeCaller', 'callerFailed', 'afterCaller']) kinds.add(verb + '.' + phase);
  }
  let failures;
  function countFailure(kind) {
    if (!kinds.has(kind)) return;
    failures ??= {};
    failures[kind] = (failures[kind] ?? 0) + 1;
  }
  denied.subscribe(countFailure);
  subscriptions.push(() => denied.unsubscribe(countFailure));
  // Rotations are counts, not latency samples. Only keep the first few details per interval.
  const bus = channel('mosetta.isolate.rotation');
  let rotations;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  function onRotation(sample) {
    const { kind, sameProfile, active, admitted, maxRequests, warm, retired } = sample ?? {};
    if (!['dead', 'quota', 'capacity', 'group'].includes(kind) || typeof sameProfile !== 'boolean'
      || ![active, admitted, warm, retired].every(count) || !(maxRequests === null || count(maxRequests))) return;
    rotations ??= { counts: { dead: 0, quota: 0, capacity: 0, group: 0 }, events: [] };
    rotations.counts[kind]++;
    if (rotations.events.length < 32) rotations.events.push({
      ms: Math.round(performance.now() - origin), kind, sameProfile, active, admitted, maxRequests, warm, retired,
    });
  }
  bus.subscribe(onRotation);
  subscriptions.push(() => bus.unsubscribe(onRotation));
  delayMonitor.enable();
  let prior = performance.eventLoopUtilization();
  const round = n => Math.round(n * 100) / 100;
  function flush(ms) {
    const metrics = {};
    for (const [key, e] of entries) {
      e.times.sort((a, b) => a - b);
      const q = p => round(e.times[Math.ceil(p * e.times.length) - 1]);
      metrics[key] = { n: e.count, total: round(e.total), p50: q(.5), p95: q(.95), max: round(e.max) };
    }
    const now = performance.eventLoopUtilization();
    const busy = round(100 * performance.eventLoopUtilization(now, prior).utilization);
    prior = now;
    series.push({ ms, busy, loopMax: round(delayMonitor.max / 1e6), assisted, metrics, ...(rotations && { rotations }), ...(failures && { failures }) });
    failures = undefined;
    rotations = undefined;
    entries.clear();
    delayMonitor.reset();
    assisted = 0;
  }
  function close() {
    for (const stop of subscriptions) stop();
    delayMonitor.disable();
  }
  return { series, flush, close, probe };
}

async function capture(loader, duration, observeMs, signal) {
  const session = duration ? new (await import('node:inspector/promises')).Session() : null;
  const points = [];
  const started = Date.now();
  const origin = performance.now();
  let last = 0;
  let queues;
  function collect() {
    const { active, warm, workers, rotations } = loader.snapshot();
    const ms = Math.round(performance.now() - origin);
    if (ms - last >= 1000) {
      queues.flush(ms);
      last = ms;
    }
    if (!session) queues.probe();
    points.push({ ms, active, warm, rotations,
      workers: workers.map(({ active, keys }) => ({ active, keys })) });
  }
  session?.connect();
  try {
    queues = observeQueues(origin);
    let counts = { samples: 0, leaf: {}, caller: {} };
    if (session) {
      await session.post('Profiler.enable');
      await session.post('Profiler.setSamplingInterval', { interval: 2000 });
      await session.post('Profiler.start');
      const until = performance.now() + duration;
      do {
        collect();
        await delay(Math.min(250, until - performance.now()), undefined, { signal });
      } while (performance.now() < until);
      const { profile } = await session.post('Profiler.stop');
      counts = aggregate(profile);
    }
    const elapsed = session ? Date.now() - started : 0;
    // The inspector is stopped before the higher-load portion of the run.
    while (performance.now() - origin < observeMs) {
      collect();
      await delay(250, undefined, { signal });
    }
    const observed = Math.round(performance.now() - origin);
    if (observed > last) queues.flush(observed);
    const sha256 = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
    return { started, elapsed, observed, sha256, ...counts, points, queues: queues.series };
  } finally {
    queues?.close();
    session?.disconnect();
  }
}

// One local, operator-triggered capture per host process. No debug socket.
// The private directory lives in the container's temporary filesystem.
export function installProfile(env, loader, { root = tmpdir(), duration = 20000, observeMs = duration, poll = 500 } = {}) {
  const countersOnly = env.MOSETTA_VPS_LOCAL_PROFILE === 'queues';
  if (!countersOnly && env.MOSETTA_VPS_LOCAL_PROFILE !== '1') return;
  const abort = new AbortController();
  const dir = mkdtempSync(join(root, 'mosetta-profile-'));
  const timer = setInterval(() => {
    if (!existsSync(join(dir, 'start'))) return;
    clearInterval(timer);
    capture(loader, countersOnly ? 0 : duration, observeMs, abort.signal).then(result => {
      const path = join(dir, 'partial');
      writeFileSync(path, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
      renameSync(path, join(dir, 'summary.json'));
    }).catch(() => {
      if (!abort.signal.aborted) console.error('Local host diagnostics failed');
    });
  }, poll);
  timer.unref();
  return () => {
    clearInterval(timer);
    abort.abort();
  };
}
