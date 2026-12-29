// Mosetta V8 Engine — Web API Bootstrap Part 3:
// Web Crypto (crypto + crypto.subtle), WebAssembly streaming helpers,
// MessageChannel, WebSocketPair, fetch(), Mosetta HostOps bindings, and request dispatcher.
(function (globalThis) {
  'use strict';

  // Keep raw invocation, host, and stream operations inside this closure.
  const {
    __nativeCrypto, __nativeGetAsyncCtx, __nativeSetAsyncCtx, __nativeHostOpStart, __nativeInvocationDone,
    __nativeStreamHead, __nativeStreamChunk, __nativeStreamEnd, __nativeStreamError,
  } = globalThis;
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (name.startsWith('__native')) delete globalThis[name];
  }

  const makeNativeError = globalThis.__mosettaMakeError;
  const toUint8View = globalThis.__mosettaToUint8View;

  // ---------------------------------------------------------------------------
  // Web Crypto API (backed by ring + aes-gcm + p256/p384/p521 + rsa in Rust)
  // ---------------------------------------------------------------------------
  function b64urlEncode(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function normAlg(alg) {
    if (typeof alg === 'string') return { name: alg };
    if (alg && typeof alg === 'object' && typeof alg.name === 'string') return alg;
    throw new TypeError('Invalid algorithm');
  }

  function normHashName(hash) {
    if (!hash) return undefined;
    return typeof hash === 'string' ? hash : hash.name;
  }

  const constructKey = {};
  const serializeCrypto = JSON.stringify;
  const parseCrypto = JSON.parse;
  let keyHandle;

  function callCrypto(opObj, data1 = null, data2 = null) {
    try {
      const b1 = data1 !== null && data1 !== undefined ? toUint8View(data1) : new Uint8Array(0);
      const b2 = data2 !== null && data2 !== undefined ? toUint8View(data2) : new Uint8Array(0);
      const ref = Object.hasOwn(opObj, 'key') ? keyHandle(opObj.key) : undefined;
      if (ref) {
        delete opObj.key;
        opObj.keyId = ref.id;
      }
      // Lease tokens survive an exception halfway through JS wrapper construction
      // only until GC. A generated pair needs independent lifetimes.
      const first = opObj.op === 'importKey' || opObj.op === 'generateKey' ? {} : undefined;
      const second = opObj.op === 'generateKey' ? {} : undefined;
      const [metaJson, bytes] = __nativeCrypto(serializeCrypto(opObj), b1, b2, ref?.owner, first, second);
      return { meta: parseCrypto(metaJson), bytes, first, second };
    } catch (e) {
      throw makeNativeError(e);
    }
  }

  class CryptoKey {
    #handle;
    #extractable;
    static {
      keyHandle = key => key.#handle;
    }
    get extractable() { return this.#extractable; }
    constructor(token, id, owner, type, extractable, algorithm, usages) {
      if (token !== constructKey) throw new TypeError('Illegal constructor');
      this.#extractable = Boolean(extractable);
      this.#handle = { id, owner, extractable: this.#extractable };
      this.type = type;
      this.algorithm = algorithm;
      this.usages = Array.from(usages || []);
    }
  }
  globalThis.CryptoKey = CryptoKey;

  const subtle = {
    async digest(algorithm, data) {
      const alg = normAlg(algorithm);
      const { bytes } = callCrypto({ op: 'digest', hash: alg.name }, data);
      return bytes.buffer;
    },

    async importKey(format, keyData, algorithm, extractable, keyUsages) {
      const alg = normAlg(algorithm);
      const fmt = String(format).toLowerCase();
      let payload;
      if (fmt === 'jwk') {
        payload = new TextEncoder().encode(JSON.stringify(keyData));
      } else {
        payload = toUint8View(keyData);
      }
      const { meta, first } = callCrypto(
        {
          op: 'importKey',
          format: fmt,
          alg: alg.name,
          hash: normHashName(alg.hash),
          namedCurve: alg.namedCurve,
        },
        payload,
      );
      const keyAlg = { name: alg.name };
      if (alg.hash) keyAlg.hash = { name: normHashName(alg.hash) };
      if (alg.namedCurve) keyAlg.namedCurve = alg.namedCurve;
      if (meta.length) keyAlg.length = meta.length;
      if (meta.modulusLength) keyAlg.modulusLength = meta.modulusLength;
      if (alg.publicExponent) keyAlg.publicExponent = new Uint8Array(alg.publicExponent);
      return new CryptoKey(constructKey, meta.keyId, first, meta.keyType, extractable, keyAlg, keyUsages);
    },

    async exportKey(format, key) {
      if (!(key instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      if (!keyHandle(key).extractable) throw new DOMException('Key is not extractable', 'InvalidAccessError');
      const fmt = String(format).toLowerCase();
      const { meta, bytes } = callCrypto({
        op: 'exportKey',
        format: fmt,
        key,
        alg: key.algorithm.name,
      });
      if (meta.kind === 'jwk') return meta.jwk;
      return bytes.buffer;
    },

    async generateKey(algorithm, extractable, keyUsages) {
      const alg = normAlg(algorithm);
      const { meta, first, second } = callCrypto({
        op: 'generateKey',
        alg: alg.name,
        length: alg.length,
        hash: normHashName(alg.hash),
        namedCurve: alg.namedCurve,
        modulusLength: alg.modulusLength,
      });
      const keyAlg = { name: alg.name };
      if (alg.length) keyAlg.length = alg.length;
      if (alg.hash) keyAlg.hash = { name: normHashName(alg.hash) };
      if (alg.namedCurve) keyAlg.namedCurve = alg.namedCurve;
      if (alg.modulusLength) keyAlg.modulusLength = alg.modulusLength;
      if (alg.publicExponent) keyAlg.publicExponent = new Uint8Array(alg.publicExponent);

      if (meta.pair) {
        const privUsages = keyUsages.filter((u) => u === 'sign' || u === 'decrypt' || u === 'unwrapKey' || u === 'deriveKey' || u === 'deriveBits');
        const pubUsages = keyUsages.filter((u) => u === 'verify' || u === 'encrypt' || u === 'wrapKey');
        return {
          privateKey: new CryptoKey(constructKey, meta.privateKeyId, first, 'private', extractable, keyAlg, privUsages),
          publicKey: new CryptoKey(constructKey, meta.publicKeyId, second, 'public', true, keyAlg, pubUsages),
        };
      }
      return new CryptoKey(constructKey, meta.keyId, first, 'secret', extractable, keyAlg, keyUsages);
    },

    async sign(algorithm, key, data) {
      if (!(key instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      const alg = normAlg(algorithm);
      const { bytes } = callCrypto(
        {
          op: 'sign',
          alg: alg.name,
          key,
          hash: normHashName(alg.hash) || normHashName(key.algorithm.hash),
          saltLength: alg.saltLength,
        },
        data,
      );
      return bytes.buffer;
    },

    async verify(algorithm, key, signature, data) {
      if (!(key instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      const alg = normAlg(algorithm);
      const { meta } = callCrypto(
        {
          op: 'verify',
          alg: alg.name,
          key,
          hash: normHashName(alg.hash) || normHashName(key.algorithm.hash),
          saltLength: alg.saltLength,
        },
        signature,
        data,
      );
      return Boolean(meta.valid);
    },

    async encrypt(algorithm, key, data) {
      if (!(key instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      const alg = normAlg(algorithm);
      const ivBytes = toUint8View(alg.iv || alg.counter);
      const aad = alg.additionalData ? toUint8View(alg.additionalData) : new Uint8Array(0);
      const { bytes } = callCrypto(
        {
          op: 'encrypt',
          alg: alg.name,
          key,
          iv: b64urlEncode(ivBytes),
          length: alg.length,
        },
        data,
        aad,
      );
      return bytes.buffer;
    },

    async decrypt(algorithm, key, data) {
      if (!(key instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      const alg = normAlg(algorithm);
      const ivBytes = toUint8View(alg.iv || alg.counter);
      const aad = alg.additionalData ? toUint8View(alg.additionalData) : new Uint8Array(0);
      const { bytes } = callCrypto(
        {
          op: 'decrypt',
          alg: alg.name,
          key,
          iv: b64urlEncode(ivBytes),
          length: alg.length,
        },
        data,
        aad,
      );
      return bytes.buffer;
    },

    async deriveBits(algorithm, baseKey, length) {
      if (!(baseKey instanceof CryptoKey)) throw new TypeError('Expected CryptoKey');
      const alg = normAlg(algorithm);
      const salt = alg.salt ? toUint8View(alg.salt) : new Uint8Array(0);
      const info = alg.info ? toUint8View(alg.info) : new Uint8Array(0);
      const { bytes } = callCrypto(
        {
          op: 'deriveBits',
          alg: alg.name,
          key: baseKey,
          hash: normHashName(alg.hash),
          iterations: alg.iterations,
          length: Number(length),
        },
        salt,
        info,
      );
      return bytes.buffer;
    },

    async deriveKey(algorithm, baseKey, derivedKeyType, extractable, keyUsages) {
      const derivedAlg = normAlg(derivedKeyType);
      const bits = derivedAlg.length || 256;
      const rawBits = await subtle.deriveBits(algorithm, baseKey, bits);
      return subtle.importKey('raw', rawBits, derivedAlg, extractable, keyUsages);
    },
  };

  class SubtleCrypto {}
  Object.assign(SubtleCrypto.prototype, subtle);
  const subtleInstance = new SubtleCrypto();

  class Crypto {
    get subtle() {
      return subtleInstance;
    }
    randomUUID() {
      return callCrypto({ op: 'randomUUID' }).meta.uuid;
    }
    getRandomValues(typedArray) {
      if (!ArrayBuffer.isView(typedArray) || typedArray instanceof DataView || typedArray instanceof Float32Array || typedArray instanceof Float64Array) {
        throw new DOMException('Expected integer TypedArray', 'TypeMismatchError');
      }
      if (typedArray.byteLength > 65536) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      const { bytes } = callCrypto({ op: 'randomBytes', len: typedArray.byteLength });
      new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength).set(bytes);
      return typedArray;
    }
  }
  globalThis.SubtleCrypto = SubtleCrypto;
  globalThis.Crypto = Crypto;
  globalThis.crypto = new Crypto();

  // ---------------------------------------------------------------------------
  // WebAssembly streaming helpers
  // ---------------------------------------------------------------------------
  if (typeof globalThis.WebAssembly === 'object' && globalThis.WebAssembly !== null) {
    globalThis.WebAssembly.compileStreaming = async function compileStreaming(source) {
      const response = await source;
      const buf = await response.arrayBuffer();
      return WebAssembly.compile(buf);
    };
    globalThis.WebAssembly.instantiateStreaming = async function instantiateStreaming(source, imports) {
      const response = await source;
      const buf = await response.arrayBuffer();
      return WebAssembly.instantiate(buf, imports);
    };
  }

  // ---------------------------------------------------------------------------
  // MessageChannel / MessagePort
  // ---------------------------------------------------------------------------
  class MessageEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.data = init.data ?? null;
      this.origin = init.origin ?? '';
      this.lastEventId = init.lastEventId ?? '';
      this.source = init.source ?? null;
      this.ports = init.ports ?? [];
    }
  }
  globalThis.MessageEvent = MessageEvent;

  class MessagePort extends EventTarget {
    constructor() {
      super();
      this._peer = null;
      this._closed = false;
      this._onmessage = null;
    }
    get onmessage() { return this._onmessage; }
    set onmessage(fn) { this._onmessage = fn; }
    start() {}
    close() {
      this._closed = true;
      this._peer = null;
    }
    postMessage(data, transfer) {
      if (this._closed || !this._peer || this._peer._closed) return;
      const peer = this._peer;
      const cloned = structuredClone(data, transfer ? { transfer } : undefined);
      setTimeout(() => {
        if (peer._closed) return;
        const evt = new MessageEvent('message', { data: cloned });
        if (typeof peer._onmessage === 'function') peer._onmessage.call(peer, evt);
        peer.dispatchEvent(evt);
      }, 0);
    }
  }

  class MessageChannel {
    constructor() {
      this.port1 = new MessagePort();
      this.port2 = new MessagePort();
      this.port1._peer = this.port2;
      this.port2._peer = this.port1;
    }
  }
  globalThis.MessagePort = MessagePort;
  globalThis.MessageChannel = MessageChannel;

  // ---------------------------------------------------------------------------
  // WebSocket & WebSocketPair (in-isolate pair)
  // ---------------------------------------------------------------------------
  class WebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url ? String(url) : '';
      this.readyState = 1; // OPEN
      this._peer = null;
      this._accepted = false;
    }
    accept() {
      this._accepted = true;
    }
    send(data) {
      if (this.readyState !== 1) throw new DOMException('WebSocket is not open', 'InvalidStateError');
      if (this._peer && this._peer.readyState === 1) {
        const peer = this._peer;
        setTimeout(() => {
          if (peer.readyState !== 1) return;
          const evt = new MessageEvent('message', { data });
          if (typeof peer.onmessage === 'function') peer.onmessage(evt);
          peer.dispatchEvent(evt);
        }, 0);
      }
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const evt = new Event('close');
      evt.code = code;
      evt.reason = reason;
      this.dispatchEvent(evt);
      if (this._peer && this._peer.readyState !== 3) {
        const peer = this._peer;
        peer.readyState = 3;
        peer.dispatchEvent(evt);
      }
    }
  }
  WebSocket.CONNECTING = 0;
  WebSocket.OPEN = 1;
  WebSocket.CLOSING = 2;
  WebSocket.CLOSED = 3;

  class WebSocketPair {
    constructor() {
      const a = new WebSocket();
      const b = new WebSocket();
      a._peer = b;
      b._peer = a;
      this[0] = a;
      this[1] = b;
    }
  }
  globalThis.WebSocket = WebSocket;
  globalThis.WebSocketPair = WebSocketPair;

  // ---------------------------------------------------------------------------
  // Async HostOp Bridge (Promises resolved by Rust event loop)
  // ---------------------------------------------------------------------------
  let _nextHostOpId = 1;
  const _pendingHostOps = new Map();
  const INV_ID_CTX_KEY = Symbol('mosetta.invId');

  globalThis.__mosettaResolveHostOp = function (id, ok, payloadJson, payloadBytes) {
    const entry = _pendingHostOps.get(id);
    if (!entry) return;
    _pendingHostOps.delete(id);
    const prev = __nativeGetAsyncCtx();
    __nativeSetAsyncCtx(entry.ctx);
    try {
      if (ok) {
        entry.resolve({ meta: payloadJson ? JSON.parse(payloadJson) : null, bytes: payloadBytes });
      } else {
        entry.reject(makeNativeError(payloadJson || 'HostOp failed'));
      }
    } finally {
      __nativeSetAsyncCtx(prev);
    }
  };

  function callHostOp(opObj, bodyBytes = null, invId = 0) {
    const id = _nextHostOpId++;
    const deferred = Promise.withResolvers();
    const cur = __nativeGetAsyncCtx();
    const ctxInvId = cur instanceof Map ? cur.get(INV_ID_CTX_KEY) : undefined;
    // A captured request binding must never inherit another invocation's grant.
    // Host-approved reusable adapters carry no grant and require a live continuation.
    const effectiveInvId = ctxInvId ?? invId;
    if (!_activeInvocations.has(effectiveInvId) || (invId && invId !== effectiveInvId)) {
      return Promise.reject(new TypeError('Inactive invocation binding'));
    }
    _pendingHostOps.set(id, {
      resolve: deferred.resolve,
      reject: deferred.reject,
      ctx: cur instanceof Map ? new Map(cur) : undefined,
    });
    try {
      const bytes = bodyBytes ? toUint8View(bodyBytes) : new Uint8Array(0);
      const accepted = __nativeHostOpStart(effectiveInvId, id, JSON.stringify(opObj), bytes);
      if (accepted === false) {
        _pendingHostOps.delete(id);
        deferred.resolve({ meta: false, bytes: new Uint8Array(0) });
      }
    } catch (error) {
      _pendingHostOps.delete(id);
      deferred.reject(error);
    }
    return deferred.promise;
  }

  // ---------------------------------------------------------------------------
  // fetch() — supports data: URLs locally + SSRF-guarded HostOps::Fetch
  // ---------------------------------------------------------------------------
  function handleDataUrl(rawUrl) {
    const rest = rawUrl.slice(5);
    const comma = rest.indexOf(',');
    if (comma === -1) throw new TypeError('Malformed data: URL');
    const meta = rest.slice(0, comma);
    const payload = rest.slice(comma + 1);
    const parts = meta.split(';');
    const isBase64 = parts.some((p) => p.toLowerCase() === 'base64');
    const mime = parts[0] && !parts[0].includes('=') && parts[0].toLowerCase() !== 'base64'
      ? parts[0]
      : 'text/plain;charset=US-ASCII';
    let bytes;
    if (isBase64) {
      const bin = atob(payload);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(payload));
    }
    return new Response(bytes, { status: 200, headers: { 'content-type': mime } });
  }

  globalThis.fetch = async function fetch(input, init) {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    if (req.signal?.aborted) throw req.signal.reason;
    if (req.url.startsWith('data:')) {
      return handleDataUrl(req.url);
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? new Uint8Array(0) : await req.bytes();
    const { meta, bytes } = await callHostOp(
      {
        op: 'fetch',
        payload: {
          request: {
            method: req.method,
            url: req.url,
            headers: req.headers._toPairs(),
            body: [],
          },
          redirect_manual: true,
        },
      },
      body,
    );
    const bodyVal =
      meta.status === 204 || meta.status === 205 || meta.status === 304 || req.method === 'HEAD'
        ? null
        : bytes && bytes.byteLength > 0
          ? bytes
          : '';
    const res = new Response(bodyVal, { status: meta.status, headers: meta.headers });
    res.url = req.url;
    return res;
  };

  // ---------------------------------------------------------------------------
  // Mosetta Zero-Hop Host Bindings (DATABASE, STORE, SECRETS, INVOKE)
  // ---------------------------------------------------------------------------
  // Responses are copied across the host boundary, never shared as live JS objects.
  // Resolve the caller at use time because FactoryGate may hold the adapter across requests.
  function cacheKey(input) {
    const r = input instanceof Request ? input : new Request(input);
    if (r.method !== 'GET' || r.headers.has('authorization') || r.headers.has('cookie')) return null;
    return 'http:' + r.url;
  }
  async function cacheOp(operation, url, res) {
    const response = res ? { status: res.status, headers: res.headers._toPairs(), body: [] } : null;
    const body = res ? await res.bytes() : null;
    return callHostOp({ op: 'cache', payload: { operation, url, response } }, body);
  }
  const responseCache = Object.freeze({
    async match(input) {
      const url = cacheKey(input);
      if (!url) return undefined;
      const { meta, bytes } = await cacheOp('match', url);
      return meta ? new Response(bytes, { status: meta.status, headers: meta.headers }) : undefined;
    },
    async put(input, res) {
      const url = cacheKey(input);
      if (!url) throw new TypeError('Cache requires an anonymous GET key');
      if (!(res instanceof Response)) throw new TypeError('Cache requires a Response');
      await cacheOp('put', url, res);
    },
    async delete(input) {
      const url = cacheKey(input);
      return url ? (await cacheOp('delete', url)).meta === true : false;
    },
  });
  const cacheStorage = Object.freeze({ default: responseCache });
  Object.defineProperty(globalThis, 'caches', {
    get() {
      const ctx = __nativeGetAsyncCtx();
      return ctx instanceof Map && _activeInvocations.get(ctx.get(INV_ID_CTX_KEY))?.cacheAllowed
        ? cacheStorage : undefined;
    },
  });

  // Separate key space for application JSON. The host derives the scope from the live grant.
  const jsonCache = Object.freeze({
    async get(key) {
      const { meta, bytes } = await cacheOp('match', 'json:' + String(key));
      return meta ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    },
    async set(key, value, ttlSec) {
      if (!Number.isInteger(ttlSec) || ttlSec < 1) throw new TypeError('Expected a positive TTL in seconds');
      const res = Response.json(value, { headers: { 'cache-control': 'public, max-age=' + ttlSec } });
      return (await cacheOp('put', 'json:' + String(key), res)).meta === true;
    },
    async delete(key) {
      return (await cacheOp('delete', 'json:' + String(key))).meta === true;
    },
    async getOrCompute(key, ttlSec, compute) {
      if (!Number.isInteger(ttlSec) || ttlSec < 1) throw new TypeError('Expected a positive TTL in seconds');
      const url = 'json:' + String(key);
      const { meta, bytes } = await cacheOp('acquire', url);
      if (meta) return JSON.parse(new TextDecoder().decode(bytes));
      try {
        const value = await compute();
        const res = Response.json(value, { headers: { 'cache-control': 'public, max-age=' + ttlSec } });
        await cacheOp('fill', url, res);
        return value;
      } finally {
        await cacheOp('release', url);
      }
    },
  });

  function buildMosettaBindings(bindingNames, invId) {
    const allowed = new Set(bindingNames || []);
    const bindings = {};
    if (allowed.has('CACHE')) bindings.CACHE = jsonCache;

    if (['DATABASE', 'DATABASE_READ', 'DATABASE_WRITE', 'DATABASE_MIGRATE'].some(name => allowed.has(name))) {
      const makeDbHandle = (ns) => ({
        async query(sql, params) {
          const { meta } = await callHostOp({
            op: 'db_query',
            payload: { sql: String(sql), params: Array.isArray(params) ? params : [], ...(ns ? { namespace: ns } : {}) },
          }, null, invId);
          return meta;
        },
        async batch(statements) {
          const { meta } = await callHostOp({
            op: 'db_batch',
            payload: { statements: Array.isArray(statements) ? statements : [], ...(ns ? { namespace: ns } : {}) },
          }, null, invId);
          return meta;
        },
        async migrate(migrations) {
          const { meta } = await callHostOp({
            op: 'db_migrate',
            payload: { migrations: Array.isArray(migrations) ? migrations : [], ...(ns ? { namespace: ns } : {}) },
          }, null, invId);
          return meta;
        },
      });
      bindings.DATABASE = Object.assign(makeDbHandle(null), {
        open(namespace) {
          return makeDbHandle(String(namespace));
        },
      });
    }

    if (allowed.has('STORE')) {
      bindings.STORE = {
        supportsConditionalWrites: true,
        async get(key, bucket) {
          const { meta } = await callHostOp({
            op: 'store_get',
            payload: { bucket: bucket ?? null, key: String(key) },
          }, null, invId);
          return meta;
        },
        async put(key, body, opts = {}) {
          const bytes =
            typeof body === 'string'
              ? new TextEncoder().encode(body)
              : toUint8View(body);
          const { meta } = await callHostOp(
            {
              op: 'store_put',
              payload: {
                bucket: opts?.bucket ?? null,
                key: String(key),
                body: [],
                content_type: opts?.contentType ?? null,
                cache_control: opts?.cacheControl ?? null,
                if_match: opts?.ifMatch ?? null,
                if_none_match: opts?.ifNoneMatch ?? null,
              },
            },
            bytes,
            invId,
          );
          return meta;
        },
        async head(key, bucket) {
          const { meta } = await callHostOp({
            op: 'store_head',
            payload: { bucket: bucket ?? null, key: String(key) },
          }, null, invId);
          return meta;
        },
        async delete(key, bucket) {
          const { meta } = await callHostOp({
            op: 'store_delete',
            payload: { bucket: bucket ?? null, key: String(key) },
          }, null, invId);
          return meta;
        },
        async list(prefix = '', bucket, limit = 1000) {
          const { meta } = await callHostOp({
            op: 'store_list',
            payload: { bucket: bucket ?? null, prefix: String(prefix), limit: Number(limit) },
          }, null, invId);
          return meta;
        },
      };
    }

    if (allowed.has('SECRETS')) {
      bindings.SECRETS = {
        async get(name) {
          const { meta } = await callHostOp({
            op: 'secret_get',
            payload: { name: String(name) },
          }, null, invId);
          return meta;
        },
      };
    }

    if (allowed.has('INVOKE')) {
      bindings.INVOKE = {
        async fetch(input, init) {
          const req = input instanceof Request && init === undefined ? input : new Request(input, init);
          const body = req.method === 'GET' || req.method === 'HEAD' ? new Uint8Array(0) : await req.bytes();
          const targetWorker = req.headers.get('x-mosetta-target-worker') || '';
          const targetVersion = Number(req.headers.get('x-mosetta-target-version') || '1');
          const { meta, bytes } = await callHostOp(
            {
              op: 'invoke_worker',
              payload: {
                target_worker: targetWorker,
                target_version: targetVersion,
                request: {
                  method: req.method,
                  url: req.url,
                  headers: req.headers._toPairs(),
                  body: [],
                },
              },
            },
            body,
            invId,
          );
          const bodyVal =
            meta.status === 204 || meta.status === 205 || meta.status === 304 || req.method === 'HEAD'
              ? null
              : bytes && bytes.byteLength > 0
                ? bytes
                : '';
          return new Response(bodyVal, { status: meta.status, headers: meta.headers });
        },
      };
    }

    if (allowed.has('LOADER')) {
      bindings.LOADER = {
        supportsContextPolicy: true,
        async eval(opts, input, init) {
          const contextPolicy = opts.contextPolicy;
          if (contextPolicy !== undefined && contextPolicy !== 'reusable' && contextPolicy !== 'isolated') {
            throw new TypeError('Invalid loader context policy');
          }
          const req = input instanceof Request && init === undefined ? input : new Request(input, init);
          const body = req.method === 'GET' || req.method === 'HEAD' ? new Uint8Array(0) : await req.bytes();
          const { meta, bytes } = await callHostOp(
            {
              op: 'eval_dynamic',
              payload: {
                worker_name: String(opts.workerName || ''),
                context_policy: contextPolicy,
                entry: String(opts.entry || 'index.js'),
                modules: opts.modules ?? null,
                static_env_json: opts.staticEnvJson ?? null,
                props_json: opts.propsJson ?? null,
                project_id: opts.projectId ?? null,
                db_namespace: opts.dbNamespace ?? null,
                db_read_only: opts.dbReadOnly === true,
                invoke_targets: opts.invokeTargets ?? [],
                owner_project_id: opts.ownerProjectId ?? null,
                allow_outbound_fetch: Boolean(opts.allowOutboundFetch),
                request: {
                  method: req.method,
                  url: req.url,
                  headers: req.headers._toPairs(),
                  body: [],
                },
              },
            },
            body,
            invId,
          );
          if (meta?.events && opts.onTelemetry) {
            try {
              const events = JSON.parse(meta.events);
              if (Array.isArray(events) && events.length <= 64) {
                Promise.resolve(opts.onTelemetry(events)).catch(() => {});
              }
            } catch { /* Diagnostics cannot fail a loader response. */ }
          }
          if (meta && meta.cacheMiss === true) {
            return { cacheMiss: true };
          }
          const bodyVal =
            meta.status === 204 || meta.status === 205 || meta.status === 304 || req.method === 'HEAD'
              ? null
              : bytes && bytes.byteLength > 0
                ? bytes
                : '';
          return new Response(bodyVal, { status: meta.status, headers: meta.headers });
        },
      };
    }

    return bindings;
  }

  function hydrateCapabilityDescriptor(val, bindings, report) {
    if (!val || typeof val !== 'object' || Array.isArray(val) || !val.__mosettaCap) {
      return val;
    }
    const kind = val.__mosettaCap;
    if (kind === 'database') {
      const db = bindings.DATABASE;
      const adaptQuery = (r) => ({
        columns: Array.isArray(r?.columns) ? r.columns : [],
        rows: Array.isArray(r?.rows) ? r.rows : [],
        changes: Number(r?.changes ?? 0),
        lastRowId: Number(r?.lastRowId ?? 0),
        rowsRead: Array.isArray(r?.rows) ? r.rows.length : 0,
        rowsWritten: Number(r?.changes ?? 0),
      });
      return {
        async query(sql, params) {
          return adaptQuery(await db.query(sql, params ?? []));
        },
        async batch(statements) {
          const list = await db.batch(statements ?? []);
          return (Array.isArray(list) ? list : []).map(adaptQuery);
        },
        async migrate(migrations) {
          return db.migrate(migrations ?? []);
        },
      };
    }
    const targetWorker = val.target;
    const invokeCap = async (subpath, payload) => {
      if (!targetWorker) throw new Error('Missing capability target');
      if (!bindings.INVOKE) throw new Error('INVOKE binding unavailable for capability bridge');
      const res = await bindings.INVOKE.fetch(`https://cap.internal/__mosetta_rt_cap__/${subpath}`, {
        method: 'POST',
        headers: {
          'x-mosetta-target-worker': targetWorker,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        try { msg = JSON.parse(text)?.error || msg; } catch {}
        throw new Error(msg || `Capability ${subpath} failed (${res.status})`);
      }
      return text ? JSON.parse(text) : null;
    };
    if (kind === 'secrets') {
      return {
        async get(name) {
          const out = await invokeCap('secrets', { props: val.props, name: String(name) });
          return out ? out.value ?? null : null;
        },
      };
    }
    if (kind === 'telemetry' && val.returnToLoader === true) {
      return { emit: report };
    }
    if (kind === 'telemetry') {
      return {
        async emit(event) {
          await invokeCap('telemetry', { props: val.props, event });
        },
      };
    }
    if (kind === 'store') {
      const callStoreHttp = (method, key, extraHeaders, body) => {
        if (!bindings.INVOKE) throw new Error('INVOKE binding unavailable for store capability');
        const headers = new Headers(extraHeaders || {});
        headers.set('x-mosetta-target-worker', targetWorker);
        headers.set('x-mosetta-cap-method', method);
        headers.set('x-mosetta-cap-key', String(key));
        headers.set('x-mosetta-cap-grant', JSON.stringify(val.grant ?? null));
        const init = { method: 'POST', headers };
        if (body !== undefined && body !== null) init.body = body;
        return bindings.INVOKE.fetch('https://cap.internal/__mosetta_rt_cap__/store', init);
      };
      return {
        get: (key) => callStoreHttp('get', key),
        conditionalGet: (key, etag) =>
          callStoreHttp('conditionalGet', key, etag ? { 'x-mosetta-cap-etag': String(etag) } : {}),
        list: async (prefix) => {
          const res = await callStoreHttp('list', prefix ?? '');
          const text = await res.text();
          if (!res.ok) throw new Error(text || `Store list failed (${res.status})`);
          return text ? JSON.parse(text) : [];
        },
        put: (key, value, meta) => {
          const extra = {};
          if (meta && typeof meta === 'object') extra['x-mosetta-cap-meta'] = JSON.stringify(meta);
          const body = typeof value === 'string' ? value : toUint8View(value);
          return callStoreHttp('put', key, extra, body);
        },
        delete: (key) => callStoreHttp('delete', key),
      };
    }
    if (kind === 'fetcher') {
      return {
        async fetch(input, init) {
          if (!bindings.INVOKE) throw new Error('INVOKE binding unavailable for fetcher capability');
          const req = input instanceof Request && init === undefined ? input : new Request(input, init);
          const body = req.method === 'GET' || req.method === 'HEAD' ? new Uint8Array(0) : await req.bytes();
          const headers = new Headers(req.headers);
          headers.set('x-mosetta-target-worker', targetWorker);
          headers.set('x-mosetta-cap-kind', String(val.service || 'fetcher'));
          headers.set('x-mosetta-cap-props', JSON.stringify(val.props ?? null));
          headers.set('x-mosetta-cap-orig-url', req.url);
          const forwardInit = { method: req.method, headers };
          if (body.byteLength > 0) forwardInit.body = body;
          return bindings.INVOKE.fetch('https://cap.internal/__mosetta_rt_cap__/fetcher', forwardInit);
        },
      };
    }
    return val;
  }

  // ---------------------------------------------------------------------------
  // Invocation Dispatcher (supports ESM export default, globalThis.default,
  // globalThis.__mosetta_worker__, addEventListener('fetch'), streaming SSE,
  // cooperative per-invocation multiplexing, cancellation, and ctx.waitUntil)
  // ---------------------------------------------------------------------------
  const _activeInvocations = new Map();
  let _nextStreamWriteId = 1;
  const _pendingStreamWrites = new Map();

  globalThis.__mosettaResolveStreamWrite = function (writeId, ok) {
    const entry = _pendingStreamWrites.get(writeId);
    if (!entry) return;
    _pendingStreamWrites.delete(writeId);
    if (entry.invState) {
      entry.invState.pendingStreamWrites.delete(writeId);
    }
    const prev = __nativeGetAsyncCtx();
    __nativeSetAsyncCtx(entry.ctx);
    try {
      entry.resolve(Boolean(ok));
    } finally {
      __nativeSetAsyncCtx(prev);
    }
  };

  function writeStreamChunk(invId, invState, chunk) {
    const writeId = _nextStreamWriteId++;
    const deferred = Promise.withResolvers();
    const cur = __nativeGetAsyncCtx();
    _pendingStreamWrites.set(writeId, {
      resolve: deferred.resolve,
      ctx: cur instanceof Map ? new Map(cur) : undefined,
      invState,
    });
    invState.pendingStreamWrites.add(writeId);
    __nativeStreamChunk(invId, chunk, writeId);
    return deferred.promise;
  }

  function settlePendingStreamWrites(invState, ok) {
    if (!invState.pendingStreamWrites || invState.pendingStreamWrites.size === 0) return;
    const writeIds = Array.from(invState.pendingStreamWrites);
    invState.pendingStreamWrites.clear();
    for (const writeId of writeIds) {
      const entry = _pendingStreamWrites.get(writeId);
      if (!entry) continue;
      _pendingStreamWrites.delete(writeId);
      const prev = __nativeGetAsyncCtx();
      __nativeSetAsyncCtx(entry.ctx);
      try {
        entry.resolve(Boolean(ok));
      } finally {
        __nativeSetAsyncCtx(prev);
      }
    }
  }

  globalThis.__mosettaCancelActive = function (invId, reason) {
    const state = _activeInvocations.get(invId);
    if (!state) return;
    if (state.reqAbort) {
      state.reqAbort.abort(new DOMException(reason || 'Cancelled', 'AbortError'));
    }
    settlePendingStreamWrites(state, false);
    if (state.streamReader) {
      const r = state.streamReader;
      state.streamReader = null;
      r.cancel(reason || 'Cancelled').catch(() => {});
    }
  };

  globalThis.__mosettaDispatch = async function (invId, reqMetaJson, bodyBytes, bindingNamesJson, staticEnvJson, propsJson, reusableAdapters) {
    const reqMeta = JSON.parse(reqMetaJson);
    const bindingNames = JSON.parse(bindingNamesJson);
    const waitUntilPromises = [];
    const reqAbort = new AbortController();
    const invState = { reqAbort, streamReader: null, pendingStreamWrites: new Set() };
    invState.cacheAllowed = bindingNames.includes("CACHE");
    _activeInvocations.set(invId, invState);
    const prevAsyncCtx = __nativeGetAsyncCtx();
    const dispatchAsyncCtx = prevAsyncCtx instanceof Map ? new Map(prevAsyncCtx) : new Map();
    dispatchAsyncCtx.set(INV_ID_CTX_KEY, invId);
    __nativeSetAsyncCtx(dispatchAsyncCtx);

    const reqInit = {
      method: reqMeta.method,
      headers: reqMeta.headers,
      signal: reqAbort.signal,
    };
    if (
      reqMeta.method !== 'GET' &&
      reqMeta.method !== 'HEAD' &&
      bodyBytes &&
      bodyBytes.byteLength > 0
    ) {
      reqInit.body = bodyBytes;
    }
    const request = new Request(reqMeta.url, reqInit);
    const bindings = buildMosettaBindings(bindingNames, reusableAdapters ? 0 : invId);
    const staticEnv = staticEnvJson ? JSON.parse(staticEnvJson) : null;
    const env = Object.assign({}, staticEnv && typeof staticEnv === 'object' ? staticEnv : null, bindings);
    // The loader receives only a snapshot taken before the HTTP head. The
    // guest may retain emit in a warm realm, so seal it on every exit path.
    let reports;
    let reportSize = 2;
    let remainingEvents = 64;
    function report(events) {
      try {
        if (!remainingEvents || !Array.isArray(events)) return;
        const count = Math.min(remainingEvents, events.length);
        remainingEvents -= count;
        for (let i = 0; i < count; i++) {
          try {
            const event = JSON.stringify(events[i]);
            if (!event || event.length + reportSize > 65536) continue;
            const size = new TextEncoder().encode(event).length + (reports?.length ? 1 : 0);
            if (reportSize + size > 65536) continue;
            reports ??= [];
            reports.push(event);
            reportSize += size;
          } catch { /* Discard invalid diagnostic data. */ }
        }
      } catch { /* A throwing array proxy must not affect the response. */ }
    }
    function sealReports() {
      remainingEvents = 0;
      try {
        return reports?.length ? '[' + reports.join(',') + ']' : undefined;
      } catch {
        return undefined;
      } finally {
        reports = undefined;
      }
    }
    let props = { bindings };
    if (propsJson) {
      const parsedProps = JSON.parse(propsJson);
      if (parsedProps && typeof parsedProps === 'object') {
        const hydratedBindings = {};
        if (parsedProps.bindings && typeof parsedProps.bindings === 'object') {
          for (const [k, v] of Object.entries(parsedProps.bindings)) {
            hydratedBindings[k] = hydrateCapabilityDescriptor(v, bindings, report);
          }
        }
        props = Object.assign({}, parsedProps, { bindings: hydratedBindings });
      }
    }
    const ctx = {
      props,
      waitUntil(promise) {
        waitUntilPromises.push(Promise.resolve(promise).catch(() => {}));
      },
      passThroughOnException() {},
    };

    try {
      let response;
      const target =
        globalThis.__mosetta_entry__ ||
        globalThis.__mosetta_worker__ ||
        globalThis.default;

      if (target && typeof target.fetch === 'function') {
        response = await target.fetch(request, env, ctx);
      } else if (typeof target === 'function') {
        response = await target(request, env, ctx);
      } else {
        // Check Service Worker `addEventListener('fetch', ...)` (supports async listeners calling respondWith after await)
        const fetchListeners = globalThis.__mosettaGlobalTarget._listeners.get('fetch');
        if (fetchListeners && fetchListeners.length > 0) {
          const responded = Promise.withResolvers();
          let hasResponded = false;
          const fetchEvent = new Event('fetch');
          fetchEvent.request = request;
          fetchEvent.respondWith = (p) => {
            if (!hasResponded) {
              hasResponded = true;
              responded.resolve(Promise.resolve(p));
            }
          };
          fetchEvent.waitUntil = (p) => ctx.waitUntil(p);
          const listenerPromises = [];
          for (const entry of fetchListeners.slice()) {
            if (entry.once) {
              globalThis.__mosettaGlobalTarget.removeEventListener('fetch', entry.listener, entry.capture);
            }
            const ret =
              typeof entry.listener === 'function'
                ? entry.listener.call(globalThis, fetchEvent)
                : entry.listener?.handleEvent?.(fetchEvent);
            if (ret && typeof ret.then === 'function') {
              listenerPromises.push(
                ret.catch((err) => {
                  if (!hasResponded) responded.reject(err);
                }),
              );
            }
          }
          if (!hasResponded && listenerPromises.length === 0) {
            throw new TypeError('FetchEvent listener did not call respondWith()');
          }
          if (!hasResponded && listenerPromises.length > 0) {
            Promise.all(listenerPromises).then(() => {
              if (!hasResponded) {
                responded.reject(new TypeError('FetchEvent listener did not call respondWith()'));
              }
            });
          }
          response = await responded.promise;
        } else {
          throw new TypeError('Worker does not export a fetch() handler');
        }
      }

      if (!(response instanceof Response)) {
        throw new TypeError('fetch() handler must return a Response');
      }

      const reportJson = sealReports();
      const headJson = JSON.stringify({
        status: response.status,
        headers: response.headers._toPairs(),
      });

      const isHead = reqMeta.method === 'HEAD';
      const hasStream = !isHead && response._bodyStream !== null;
      const hasStaticBytes = !isHead && !hasStream && response._bodyBytes !== null && response._bodyBytes.byteLength > 0;

      if (hasStream) {
        __nativeStreamHead(invId, headJson, true, reportJson);
        const reader = response._bodyStream.getReader();
        invState.streamReader = reader;
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk =
              value instanceof Uint8Array
                ? value
                : ArrayBuffer.isView(value)
                  ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                  : typeof value === 'string'
                    ? new TextEncoder().encode(value)
                    : null;
            if (chunk === null) {
              throw new TypeError('Response ReadableStream chunk must be Uint8Array');
            }
            if (chunk.byteLength > 0) {
              const ok = await writeStreamChunk(invId, invState, chunk);
              if (!ok) {
                if (invState.streamReader === reader) {
                  invState.streamReader = null;
                }
                reader.cancel('Stream closed').catch(() => {});
                break;
              }
            }
          }
          __nativeStreamEnd(invId);
        } catch (streamErr) {
          __nativeStreamError(invId, String(streamErr?.stack || streamErr));
        } finally {
          invState.streamReader = null;
          settlePendingStreamWrites(invState, false);
          try { reader.releaseLock(); } catch {}
        }
      } else if (hasStaticBytes) {
        __nativeStreamHead(invId, headJson, false, reportJson);
        __nativeStreamChunk(invId, response._bodyBytes, 0);
        __nativeStreamEnd(invId);
      } else {
        __nativeStreamHead(invId, headJson, false, reportJson);
        __nativeStreamEnd(invId);
      }

      // Wait for all ctx.waitUntil tasks before signaling invocation completion
      if (waitUntilPromises.length > 0) {
        await Promise.allSettled(waitUntilPromises);
      }
      __nativeInvocationDone(invId, true, String(waitUntilPromises.length));
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      __nativeInvocationDone(invId, false, msg);
    } finally {
      remainingEvents = 0;
      reports = undefined;
      settlePendingStreamWrites(invState, false);
      __nativeSetAsyncCtx(prevAsyncCtx);
      _activeInvocations.delete(invId);
    }
  };
})(globalThis);
