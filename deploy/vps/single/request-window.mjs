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
  return url.hostname;
}

export function requestWindow(env) {
  if (env.MOSETTA_VPS_REQUEST_WINDOW === undefined || env.MOSETTA_VPS_REQUEST_WINDOW === '0') return;
  if (env.MOSETTA_VPS_REQUEST_WINDOW !== '1' || !env.PROJECTS_DOMAIN?.trim()) {
    throw new Error('Invalid VPS request window configuration');
  }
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
    const key = interactive(request, suffix);
    if (!key) return handle(request);
    if (queued >= maxQueued) {
      record('overflow', 0);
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
        observe(elapsed);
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
      observe(elapsed);
      return await handle(request);
    } finally {
      clearTimeout(timer);
      done();
    }
  };
}
