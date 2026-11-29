// Worker isolate message bridge: capability responses, request execution/streaming, and entry bootstrap.

export const WORKER_BRIDGE_SOURCE = `// 6. Message handler for host -> worker capability responses, aborts, and requests.
let entryFetch = null;

function handleCapMessage(msg) {
  if (msg.type === 'cap-res') {
    const pending = pendingCaps.get(msg.capId);
    if (!pending) return;
    pendingCaps.delete(msg.capId);
    if (!msg.ok) {
      const err = createError(msg.error?.message || 'Capability call failed');
      if (msg.error?.name) err.name = msg.error.name;
      pending.reject(err);
      return;
    }
    pending.resolve(msg.value);
    return;
  }

  if (msg.type === 'cap-res-head') {
    const pending = pendingCaps.get(msg.capId);
    if (!pending) return;
    pendingCaps.delete(msg.capId);
    const headers = new Headers(msg.headers || []);
    if (!msg.hasBody || NULL_BODY_STATUSES.has(msg.status)) {
      pending.resolve(new Response(null, { status: msg.status, statusText: msg.statusText || '', headers }));
      return;
    }
    const stream = new ReadableStream({
      start(controller) {
        activeCapStreams.set(msg.capId, controller);
      },
      cancel() {
        activeCapStreams.delete(msg.capId);
        port.postMessage({ type: 'cap-cancel', capId: msg.capId });
      },
    });
    pending.resolve(new Response(stream, { status: msg.status, statusText: msg.statusText || '', headers }));
    return;
  }

  if (msg.type === 'cap-res-chunk') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      try {
        controller.enqueue(msg.chunk);
      } catch {
        activeCapStreams.delete(msg.capId);
      }
    }
    return;
  }

  if (msg.type === 'cap-res-end') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      activeCapStreams.delete(msg.capId);
      try {
        controller.close();
      } catch {
        // Ignore already closed stream.
      }
    }
    return;
  }

  if (msg.type === 'cap-res-err') {
    const controller = activeCapStreams.get(msg.capId);
    if (controller) {
      activeCapStreams.delete(msg.capId);
      try {
        controller.error(createError(msg.message || 'Capability stream failed'));
      } catch {
        // Ignore already errored stream.
      }
    }
  }
}

async function handleRequest(msg) {
  const id = msg.id;
  const ac = new AbortController();
  activeAbortControllers.set(id, ac);
  const state = { id, subrequests: 0, violation: null };
  let headSent = false;

  try {
    await requestStateStorage.run(state, async () => {
      const reqInit = { method: msg.method, headers: msg.headers || [], signal: ac.signal };
      if (msg.body !== null && msg.body !== undefined && msg.method !== 'GET' && msg.method !== 'HEAD') {
        reqInit.body = msg.body;
      }
      const req = new Request(msg.url, reqInit);
      const proxyBindings = buildBindings(id, msg.manifest);
      const ctx = {
        props: { bindings: proxyBindings },
        waitUntil(promise) {
          Promise.resolve(promise).catch(() => {});
        },
      };

      const elu0 = performance.eventLoopUtilization();
      const res = await entryFetch(req, staticEnv, ctx);
      const cpuMs = performance.eventLoopUtilization(elu0).active;

      if (state.violation && res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        port.postMessage({
          type: 'req-err',
          id,
          limitCode: state.violation.code,
          message: state.violation.message,
          status: state.violation.status,
          details: state.violation.details,
        });
        return;
      }

      if (cpuMs > limits.maxCpuMs) {
        await res.body?.cancel().catch(() => {});
        port.postMessage({
          type: 'req-err',
          id,
          limitCode: 'CPU_LIMIT_EXCEEDED',
          message: 'Request exceeded ' + limits.maxCpuMs + 'ms active CPU limit (' + cpuMs.toFixed(1) + 'ms, CF ∩ VPS intersection)',
          status: 500,
          details: { cpuMs, maxCpuMs: limits.maxCpuMs },
        });
        return;
      }

      const isNullBody = NULL_BODY_STATUSES.has(res.status) || res.body === null;
      headSent = true;
      port.postMessage({
        type: 'res-head',
        id,
        status: res.status,
        statusText: res.statusText || '',
        headers: [...res.headers.entries()],
        hasBody: !isNullBody,
        cpuMs,
        subrequests: state.subrequests,
      });

      if (isNullBody) {
        return;
      }

      const reader = res.body.getReader();
      activeResponseReaders.set(id, reader);
      const textEncoder = new TextEncoder();

      while (true) {
        const next = await reader.read();
        const streamCpuMs = performance.eventLoopUtilization(elu0).active;
        if (streamCpuMs > limits.maxCpuMs) {
          await reader.cancel().catch(() => {});
          port.postMessage({
            type: 'res-err',
            id,
            limitCode: 'CPU_LIMIT_EXCEEDED',
            message: 'Request stream exceeded ' + limits.maxCpuMs + 'ms active CPU limit (' + streamCpuMs.toFixed(1) + 'ms, CF ∩ VPS intersection)',
            status: 500,
            details: { cpuMs: streamCpuMs, maxCpuMs: limits.maxCpuMs },
          });
          return;
        }
        if (next.done) {
          port.postMessage({ type: 'res-end', id });
          return;
        }
        const chunk = next.value instanceof Uint8Array
          ? next.value
          : typeof next.value === 'string'
            ? textEncoder.encode(next.value)
            : next.value instanceof ArrayBuffer
              ? new Uint8Array(next.value)
              : ArrayBuffer.isView(next.value)
                ? new Uint8Array(next.value.buffer, next.value.byteOffset, next.value.byteLength)
                : textEncoder.encode(String(next.value));
        port.postMessage({ type: 'res-chunk', id, chunk });
      }
    });
  } catch (err) {
    const violation = extractLimitViolation(err, state);
    if (headSent) {
      port.postMessage({
        type: 'res-err',
        id,
        limitCode: violation?.code,
        message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
        status: violation?.status ?? 500,
        details: violation?.details,
      });
    } else {
      port.postMessage({
        type: 'req-err',
        id,
        limitCode: violation?.code,
        name: err instanceof Error ? err.name : 'Error',
        message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
        status: violation?.status ?? 500,
        details: violation?.details,
      });
    }
  } finally {
    activeAbortControllers.delete(id);
    activeResponseReaders.delete(id);
  }
}

port.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'req') {
    void handleRequest(msg);
    return;
  }
  if (msg.type === 'abort') {
    const ac = activeAbortControllers.get(msg.id);
    if (ac) ac.abort(new DOMException('The operation was aborted.', 'AbortError'));
    const reader = activeResponseReaders.get(msg.id);
    if (reader) {
      activeResponseReaders.delete(msg.id);
      void reader.cancel().catch(() => {});
    }
    return;
  }
  handleCapMessage(msg);
});

// 7. Import the isolate entry module ONCE during warm-up (before request ELU metering starts).
try {
  const entryUrl = ISOLATE_SCHEME + workerData.mainModule;
  validateIsolateUrl(entryUrl);
  if (!virtualSourceByUrl.has(entryUrl)) {
    throw createError('Isolate main module "' + workerData.mainModule + '" is missing');
  }
  const userMod = await import(entryUrl);
  const defaultExport = userMod.default;
  entryFetch = typeof defaultExport?.fetch === 'function'
    ? defaultExport.fetch.bind(defaultExport)
    : typeof userMod.fetch === 'function'
      ? userMod.fetch.bind(userMod)
      : typeof defaultExport === 'function'
        ? defaultExport
        : null;
  if (!entryFetch) {
    throw createError('Isolate main module "' + workerData.mainModule + '" must default-export { fetch(request, env, ctx) }');
  }
  port.postMessage({ type: 'ready' });
} catch (err) {
  const violation = extractLimitViolation(err, null);
  port.postMessage({
    type: 'boot-err',
    limitCode: violation?.code,
    name: err instanceof Error ? err.name : 'Error',
    message: violation?.message ?? (err instanceof Error ? err.message : String(err)),
    status: violation?.status ?? 500,
    details: violation?.details,
  });
}`;
