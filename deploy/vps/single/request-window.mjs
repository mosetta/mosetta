import { channel } from 'node:diagnostics_channel';

const profile = channel('mosetta.vps.window');
function record(kind, ms) {
  if (profile.hasSubscribers) profile.publish({ kind, ms });
}

// Smooth bursts before credentials, SQL leases or worker slots are acquired.
// This is not a quota. Overflow and expired waits take the original path with
// its existing limits. A slow upload or a nested call cannot monopolize a turn.
const limit = 8;
const maxWaitMs = 500;
const maxQueued = 32;

function interactive(request, suffix) {
  if (request.method === 'GET') {
    if (!request.headers.get('accept')?.includes('text/html')) return;
  } else if (request.method === 'POST') {
    const size = request.headers.get('content-length');
    if (!size || !/^\d+$/.test(size) || Number(size) > 65536) return;
  } else return;
  if (request.headers.get('accept')?.includes('text/event-stream')) return;
  const url = new URL(request.url);
  if (!url.hostname.endsWith(suffix) || url.pathname.startsWith('/__mosetta')) return;
  if (request.method === 'POST' && !url.pathname.startsWith('/api/server-action/')) return;
  return url;
}

// A slow operation can outlive its ordinary window turn. Pace additional
// calls *before* reading credentials or acquiring SQL or isolate resources.
// Origin and path are scheduling hints only. Alternate spellings, overflow
// and nested calls still pass all normal site, identity and worker limits.
function slowStarts() {
  const bySite = new Map();
  let waiting = 0, tracked = 0;

  function busy(site, action) {
    if (site.calls.size >= 7) return true;
    if (!action || site.calls.size < 2) return false;
    let same = 0, first;
    for (const call of site.calls) {
      if (call.action !== action) continue;
      first ??= call.start;
      if (++same === 2) return performance.now() - first >= 120;
    }
    return false;
  }

  function take(site, action) {
    const call = { action, start: performance.now() };
    site.calls.add(call);
    tracked++;
    return () => {
      site.calls.delete(call);
      tracked--;
      // A slow route must not hold up an eligible sibling. Hand off before
      // resuming the promise so that a fresh arrival cannot take its place.
      const next = site.queue.find(item => !busy(site, item.action));
      if (next) next.grant();
      if (!site.calls.size && !site.queue.length) bySite.delete(site.name);
    };
  }

  function defer(site, action, signal) {
    const turn = Promise.withResolvers();
    function finish(granted) {
      const index = site.queue.indexOf(job);
      if (index < 0) return;
      site.queue.splice(index, 1);
      waiting--;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      turn.resolve(granted ? take(site, action) : undefined);
    }
    const job = { action, grant: () => finish(true) };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, 3600);
    site.queue.push(job);
    waiting++;
    signal.addEventListener('abort', cancel, { once: true });
    return turn.promise;
  }

  return async (url, request, dispatch) => {
    const { signal } = request;
    signal.throwIfAborted();
    const name = url.hostname;
    if (tracked >= 64 || url.pathname.length > 2048) return dispatch(0);
    const action = request.method === 'POST' ? url.pathname : null;
    const site = bySite.get(name) ?? { name, calls: new Set(), queue: [] };
    bySite.set(name, site);
    let release, elapsed = 0;
    if (busy(site, action)) {
      if (waiting >= 64 || site.queue.length >= 32) {
        record('spill', 0);
        return dispatch(0);
      }
      const start = performance.now();
      release = await defer(site, action, signal);
      elapsed = performance.now() - start;
    } else release = take(site, action);
    try {
      signal.throwIfAborted();
      if (elapsed) record(release ? 'paced' : 'resumed', elapsed);
      return await dispatch(elapsed);
    } finally {
      release?.();
    }
  };
}

export function requestWindow(env) {
  if (env.MOSETTA_VPS_REQUEST_WINDOW === undefined || env.MOSETTA_VPS_REQUEST_WINDOW === '0') return;
  if (env.MOSETTA_VPS_REQUEST_WINDOW !== '1' || !env.PROJECTS_DOMAIN?.trim()) {
    throw new Error('Invalid VPS request window configuration');
  }
  const mode = env.MOSETTA_VPS_SLOW_STARTS ?? '0';
  if (mode !== '0' && mode !== '1') throw new Error('Invalid VPS slow start configuration');
  const pace = mode === '1' ? slowStarts() : undefined;
  const suffix = '.' + env.PROJECTS_DOMAIN.trim().toLowerCase();
  const queues = new Map();
  let active = 0, queued = 0;

  function release() {
    if (!queued) {
      active--;
      return;
    }
    // Hand the slot to the next site. Returning a nonempty queue to the
    // back keeps ordering within each origin while alternating busy sites.
    const [key, queue] = queues.entries().next().value;
    const job = queue.shift();
    queues.delete(key);
    if (queue.length) queues.set(key, queue);
    queued--;
    job.grant();
  }

  function wait(key, signal) {
    const turn = Promise.withResolvers();
    const queue = queues.get(key) ?? [];
    const cancel = () => {
      const at = queue.indexOf(job);
      if (at < 0) return;
      queue.splice(at, 1);
      if (!queue.length) queues.delete(key);
      queued--;
      turn.resolve(false);
    };
    const job = { grant: () => turn.resolve(true) };
    queue.push(job);
    queues.set(key, queue);
    queued++;
    const timer = setTimeout(cancel, maxWaitMs);
    signal.addEventListener('abort', cancel, { once: true });
    return turn.promise.finally(() => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    });
  }

  return async (request, handle, observe) => {
    const url = interactive(request, suffix);
    if (!url) return handle(request);
    return pace
      ? pace(url, request, delay => dispatch(url.hostname, request, handle, observe, delay))
      : dispatch(url.hostname, request, handle, observe, 0);
  };

  async function dispatch(key, request, handle, observe, delay) {
    if (queued >= maxQueued) {
      record('overflow', 0);
      if (delay) observe(delay);
      return handle(request);
    }
    const { signal } = request;
    signal.throwIfAborted();
    let elapsed = 0;
    if (active >= limit) {
      const start = performance.now();
      const acquired = await wait(key, signal);
      elapsed = performance.now() - start;
      if (!acquired) {
        signal.throwIfAborted();
        record('expired', elapsed);
        observe(elapsed + delay);
        return handle(request);
      }
    } else active++;

    // Release at response headers, including for streams. Bound a dependency
    // cycle through the public endpoint without cancelling or retrying the work.
    let held = true;
    const done = () => {
      if (!held) return;
      held = false;
      release();
    };
    const start = profile.hasSubscribers ? performance.now() : undefined;
    const timer = setTimeout(() => {
      if (start !== undefined) record('released', performance.now() - start);
      done();
    }, maxWaitMs);
    try {
      signal.throwIfAborted();
      record('entered', elapsed);
      observe(elapsed + delay);
      return await handle(request);
    } finally {
      clearTimeout(timer);
      done();
    }
  }
}
