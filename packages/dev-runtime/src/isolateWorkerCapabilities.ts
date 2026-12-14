// Worker isolate capability RPC proxies over parentPort (store, secrets, database, telemetry, fetch).

export const WORKER_CAPABILITIES_SOURCE = `// 4. Capability RPC helpers over parentPort.
function sendCapRpc(reqId, binding, kind, op, args) {
  const capId = nextCapId++;
  return new Promise((resolve, reject) => {
    pendingCaps.set(capId, { resolve, reject, kind });
    port.postMessage({
      type: 'cap-req',
      capId,
      reqId,
      binding,
      kind,
      op,
      args,
    });
  });
}

function buildResponseFromPayload(payload) {
  const status = payload.status;
  const headers = new Headers(payload.headers || []);
  const body = NULL_BODY_STATUSES.has(status) || payload.body === null || payload.body === undefined
    ? null
    : payload.body;
  return new Response(body, {
    status,
    statusText: payload.statusText || '',
    headers,
  });
}

function makeStoreProxy(reqId, binding) {
  return {
    async get(key) {
      const res = await sendCapRpc(reqId, binding, 'store', 'get', { key });
      return buildResponseFromPayload(res);
    },
    async conditionalGet(key, etag) {
      const res = await sendCapRpc(reqId, binding, 'store', 'conditionalGet', { key, etag: etag ?? null });
      return buildResponseFromPayload(res);
    },
    async list(prefix) {
      return sendCapRpc(reqId, binding, 'store', 'list', { prefix });
    },
    async put(key, body, meta) {
      const isText = typeof body === 'string';
      const payloadBody = isText
        ? body
        : body instanceof Uint8Array
          ? body
          : new Uint8Array(body);
      const res = await sendCapRpc(reqId, binding, 'store', 'put', {
        key,
        body: payloadBody,
        isText,
        meta,
      });
      return buildResponseFromPayload(res);
    },
    async delete(key) {
      const res = await sendCapRpc(reqId, binding, 'store', 'delete', { key });
      return buildResponseFromPayload(res);
    },
  };
}

function makeSecretsProxy(reqId, binding) {
  return {
    async get(name) {
      return sendCapRpc(reqId, binding, 'secrets', 'get', { name });
    },
  };
}

function makeDatabaseProxy(reqId, binding) {
  return {
    query(sql, params) {
      return sendCapRpc(reqId, binding, 'database', 'query', { sql, params });
    },
    batch(statements) {
      return sendCapRpc(reqId, binding, 'database', 'batch', { statements });
    },
    migrate(migrations) {
      return sendCapRpc(reqId, binding, 'database', 'migrate', { migrations });
    },
  };
}

async function callFetchCapability(reqId, binding, input, init) {
  const req = input instanceof Request
    ? (init ? new Request(input, init) : input)
    : new Request(input, init);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD' && req.body !== null;
  const body = hasBody ? new Uint8Array(await req.arrayBuffer()) : null;
  return sendCapRpc(reqId, binding, 'fetch', 'fetch', {
    method: req.method,
    url: req.url,
    headers: [...req.headers.entries()],
    body,
  });
}

function makeFetchProxy(reqId, binding) {
  return {
    fetch(input, init) {
      return callFetchCapability(reqId, binding, input, init);
    },
  };
}

function buildBindings(reqId, manifest) {
  const bindings = { ...(manifest?.data ?? {}) };
  for (const cap of manifest?.caps ?? []) {
    if (cap.kind === 'store') bindings[cap.name] = makeStoreProxy(reqId, cap.name);
    else if (cap.kind === 'secrets') bindings[cap.name] = makeSecretsProxy(reqId, cap.name);
    else if (cap.kind === 'database') bindings[cap.name] = makeDatabaseProxy(reqId, cap.name);
    else if (cap.kind === 'telemetry') bindings[cap.name] = {
      emit: (events) => sendCapRpc(reqId, cap.name, 'telemetry', 'emit', { events }),
    };
    else if (cap.kind === 'fetch') bindings[cap.name] = makeFetchProxy(reqId, cap.name);
  }
  return bindings;
}`;
