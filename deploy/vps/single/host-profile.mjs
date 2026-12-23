import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

async function capture(loader, duration, signal) {
  const { Session } = await import('node:inspector/promises');
  const session = new Session();
  const points = [];
  const started = Date.now();
  function collect() {
    const { active, warm, workers, rotations } = loader.snapshot();
    points.push({ ms: Date.now() - started, active, warm, rotations,
      workers: workers.map(({ active, keys }) => ({ active, keys })) });
  }
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: 2000 });
    await session.post('Profiler.start');
    const until = performance.now() + duration;
    do {
      collect();
      await delay(Math.min(250, until - performance.now()), undefined, { signal });
    } while (performance.now() < until);
    const { profile } = await session.post('Profiler.stop');
    const sha256 = createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex');
    return { started, elapsed: Date.now() - started, sha256, ...aggregate(profile), points };
  } finally {
    session.disconnect();
  }
}

// One local, operator-triggered capture per host process. No debug socket.
// The private directory lives in the container's temporary filesystem.
export function installProfile(env, loader, { root = tmpdir(), duration = 20000, poll = 500 } = {}) {
  if (env.MOSETTA_VPS_LOCAL_PROFILE !== '1') return;
  const abort = new AbortController();
  const dir = mkdtempSync(join(root, 'mosetta-profile-'));
  const timer = setInterval(() => {
    if (!existsSync(join(dir, 'start'))) return;
    clearInterval(timer);
    capture(loader, duration, abort.signal).then(result => {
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
