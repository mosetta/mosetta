// Mosetta V8 Engine — Web API Bootstrap Part 1:
// Core globals, DOMException, Events, Abort, Timers, AsyncLocalStorage/AsyncContext,
// Encoding (TextEncoder/TextDecoder/atob/btoa), URL/URLSearchParams/URLPattern, structuredClone.
(function (globalThis) {
  'use strict';

  // The last bootstrap removes native globals before any worker code runs.
  const {
    __nativeGetAsyncCtx, __nativeSetAsyncCtx, __nativeSetTimer, __nativeClearTimer,
    __nativeNowMs, __nativeLog, __nativeDecoderCreate, __nativeDecoderDecode,
    __nativeStructuredClone, __nativeUrlParse, __nativeUrlMutate,
    __nativeUrlPatternCompile, __nativeUrlPatternExec,
  } = globalThis;

  globalThis.self = globalThis;
  globalThis.global = globalThis;

  // ---------------------------------------------------------------------------
  // DOMException
  // ---------------------------------------------------------------------------
  const DOM_EXCEPTION_CODES = {
    IndexSizeError: 1,
    HierarchyRequestError: 3,
    WrongDocumentError: 4,
    InvalidCharacterError: 5,
    NoModificationAllowedError: 7,
    NotFoundError: 8,
    NotSupportedError: 9,
    InUseAttributeError: 10,
    InvalidStateError: 11,
    SyntaxError: 12,
    InvalidModificationError: 13,
    NamespaceError: 14,
    InvalidAccessError: 15,
    TypeMismatchError: 17,
    SecurityError: 18,
    NetworkError: 19,
    AbortError: 20,
    URLMismatchError: 21,
    QuotaExceededError: 22,
    TimeoutError: 23,
    InvalidNodeTypeError: 24,
    DataCloneError: 25,
  };

  class DOMException extends Error {
    constructor(message = '', name = 'Error') {
      super(String(message));
      this.name = String(name);
      this.code = DOM_EXCEPTION_CODES[this.name] ?? 0;
    }
  }
  globalThis.DOMException = DOMException;

  function makeNativeError(raw) {
    const str = String(raw?.message ?? raw ?? 'Error');
    const idx = str.indexOf(':');
    if (idx > 0 && idx < 32) {
      const kind = str.slice(0, idx);
      const msg = str.slice(idx + 1);
      if (kind === 'TypeError') return new TypeError(msg);
      if (kind === 'RangeError') return new RangeError(msg);
      if (kind === 'SyntaxError') return new SyntaxError(msg);
      if (kind === 'URIError') return new URIError(msg);
      if (
        kind in DOM_EXCEPTION_CODES ||
        kind === 'OperationError' ||
        kind === 'DataError'
      ) {
        return new DOMException(msg, kind);
      }
    }
    return raw instanceof Error ? raw : new Error(str);
  }
  globalThis.__mosettaMakeError = makeNativeError;

  // ---------------------------------------------------------------------------
  // performance & console
  // ---------------------------------------------------------------------------
  const perfOrigin = Date.now();
  class Performance {
    get timeOrigin() {
      return perfOrigin;
    }
    now() {
      return __nativeNowMs();
    }
  }
  globalThis.Performance = Performance;
  globalThis.performance = new Performance();

  function formatConsoleArgs(args) {
    return args
      .map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
  }

  globalThis.console = {
    debug(...args) { __nativeLog('debug', formatConsoleArgs(args)); },
    log(...args) { __nativeLog('log', formatConsoleArgs(args)); },
    info(...args) { __nativeLog('info', formatConsoleArgs(args)); },
    warn(...args) { __nativeLog('warn', formatConsoleArgs(args)); },
    error(...args) { __nativeLog('error', formatConsoleArgs(args)); },
    assert(cond, ...args) {
      if (!cond) __nativeLog('error', 'Assertion failed: ' + formatConsoleArgs(args));
    },
    dir(obj) { __nativeLog('log', formatConsoleArgs([obj])); },
    trace(...args) { __nativeLog('log', formatConsoleArgs(args)); },
  };

  // ---------------------------------------------------------------------------
  // Event, CustomEvent, EventTarget
  // ---------------------------------------------------------------------------
  class Event {
    constructor(type, init = {}) {
      if (arguments.length < 1) throw new TypeError('Event requires type');
      this.type = String(type);
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
      this.composed = Boolean(init?.composed);
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this.srcElement = null;
      this.eventPhase = 0;
      this.isTrusted = false;
      this.timeStamp = performance.now();
      this._stopPropagation = false;
      this._stopImmediatePropagation = false;
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
    }
    stopPropagation() {
      this._stopPropagation = true;
    }
    stopImmediatePropagation() {
      this._stopPropagation = true;
      this._stopImmediatePropagation = true;
    }
    composedPath() {
      return this.target ? [this.target] : [];
    }
  }

  class CustomEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.detail = init && 'detail' in init ? init.detail : null;
    }
  }

  class ErrorEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.message = init?.message !== undefined ? String(init.message) : '';
      this.filename = init?.filename !== undefined ? String(init.filename) : '';
      this.lineno = init?.lineno !== undefined ? Number(init.lineno) : 0;
      this.colno = init?.colno !== undefined ? Number(init.colno) : 0;
      this.error = init && 'error' in init ? init.error : null;
    }
  }

  class PromiseRejectionEvent extends Event {
    constructor(type, init = {}) {
      super(type, init);
      this.promise = init?.promise ?? null;
      this.reason = init && 'reason' in init ? init.reason : undefined;
    }
  }

  class EventTarget {
    constructor() {
      this._listeners = new Map();
    }
    addEventListener(type, listener, options) {
      if (!listener) return;
      const t = String(type);
      const opts = typeof options === 'boolean' ? { capture: options } : (options || {});
      const capture = Boolean(opts.capture);
      const once = Boolean(opts.once);
      const signal = opts.signal;
      if (signal?.aborted) return;
      if (!this._listeners) this._listeners = new Map();
      let list = this._listeners.get(t);
      if (!list) {
        list = [];
        this._listeners.set(t, list);
      }
      if (list.some((entry) => entry.listener === listener && entry.capture === capture)) {
        return;
      }
      const entry = { listener, capture, once };
      list.push(entry);
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', () => this.removeEventListener(t, listener, capture), { once: true });
      }
    }
    removeEventListener(type, listener, options) {
      if (!this._listeners || !listener) return;
      const t = String(type);
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const list = this._listeners.get(t);
      if (!list) return;
      const idx = list.findIndex((e) => e.listener === listener && e.capture === capture);
      if (idx !== -1) list.splice(idx, 1);
    }
    dispatchEvent(event) {
      if (!(event instanceof Event)) throw new TypeError('Argument must be an Event');
      event.target = this;
      event.currentTarget = this;
      event.srcElement = this;
      event.eventPhase = 2;
      const list = this._listeners?.get(event.type);
      if (list && list.length > 0) {
        const snapshot = list.slice();
        for (const entry of snapshot) {
          if (entry.once) {
            this.removeEventListener(event.type, entry.listener, entry.capture);
          }
          if (typeof entry.listener === 'function') {
            entry.listener.call(this, event);
          } else if (typeof entry.listener?.handleEvent === 'function') {
            entry.listener.handleEvent(event);
          }
          if (event._stopImmediatePropagation) break;
        }
      }
      event.eventPhase = 0;
      event.currentTarget = null;
      return !event.defaultPrevented;
    }
  }

  globalThis.Event = Event;
  globalThis.CustomEvent = CustomEvent;
  globalThis.ErrorEvent = ErrorEvent;
  globalThis.PromiseRejectionEvent = PromiseRejectionEvent;
  globalThis.EventTarget = EventTarget;

  globalThis.navigator = Object.freeze({
    userAgent: 'Mosetta-Runtime/0.1',
  });
  globalThis.onerror = null;
  globalThis.onunhandledrejection = null;
  globalThis.onrejectionhandled = null;
  globalThis.reportError = function reportError(error) {
    const evt = new ErrorEvent('error', {
      message: error instanceof Error ? error.message : String(error),
      error,
    });
    if (typeof globalThis.onerror === 'function') {
      try {
        globalThis.onerror(evt.message, evt.filename, evt.lineno, evt.colno, error);
      } catch {}
    }
    _globalTarget.dispatchEvent(evt);
  };

  // Global EventTarget methods (for addEventListener('fetch', ...))
  const _globalTarget = new EventTarget();
  globalThis.addEventListener = (t, l, o) => _globalTarget.addEventListener(t, l, o);
  globalThis.removeEventListener = (t, l, o) => _globalTarget.removeEventListener(t, l, o);
  globalThis.dispatchEvent = (e) => _globalTarget.dispatchEvent(e);
  globalThis.__mosettaGlobalTarget = _globalTarget;

  // ---------------------------------------------------------------------------
  // AsyncLocalStorage & AsyncContext (backed by V8 ContinuationPreservedEmbedderData)
  // ---------------------------------------------------------------------------
  class AsyncLocalStorage {
    constructor() {
      this._sym = Symbol('als');
    }
    getStore() {
      const map = __nativeGetAsyncCtx();
      return map && typeof map === 'object' ? map.get(this._sym) : undefined;
    }
    run(store, fn, ...args) {
      const prev = __nativeGetAsyncCtx();
      const next = new Map(prev instanceof Map ? prev : undefined);
      next.set(this._sym, store);
      __nativeSetAsyncCtx(next);
      try {
        return fn(...args);
      } finally {
        __nativeSetAsyncCtx(prev);
      }
    }
    exit(fn, ...args) {
      const prev = __nativeGetAsyncCtx();
      const next = new Map(prev instanceof Map ? prev : undefined);
      next.delete(this._sym);
      __nativeSetAsyncCtx(next);
      try {
        return fn(...args);
      } finally {
        __nativeSetAsyncCtx(prev);
      }
    }
    enterWith(store) {
      const prev = __nativeGetAsyncCtx();
      const next = new Map(prev instanceof Map ? prev : undefined);
      next.set(this._sym, store);
      __nativeSetAsyncCtx(next);
    }
    disable() {
      const prev = __nativeGetAsyncCtx();
      if (prev instanceof Map) {
        const next = new Map(prev);
        next.delete(this._sym);
        __nativeSetAsyncCtx(next);
      }
    }
  }

  class AsyncContextVariable {
    constructor(options = {}) {
      this._sym = Symbol(options.name || 'var');
      this._defaultValue = options.defaultValue;
      this.name = options.name || '';
    }
    get() {
      const map = __nativeGetAsyncCtx();
      if (map instanceof Map && map.has(this._sym)) {
        return map.get(this._sym);
      }
      return this._defaultValue;
    }
    run(value, fn, ...args) {
      const prev = __nativeGetAsyncCtx();
      const next = new Map(prev instanceof Map ? prev : undefined);
      next.set(this._sym, value);
      __nativeSetAsyncCtx(next);
      try {
        return fn(...args);
      } finally {
        __nativeSetAsyncCtx(prev);
      }
    }
  }

  class AsyncContextSnapshot {
    constructor() {
      const cur = __nativeGetAsyncCtx();
      this._captured = cur instanceof Map ? new Map(cur) : undefined;
    }
    run(fn, ...args) {
      const prev = __nativeGetAsyncCtx();
      __nativeSetAsyncCtx(this._captured);
      try {
        return fn(...args);
      } finally {
        __nativeSetAsyncCtx(prev);
      }
    }
    static wrap(fn) {
      const snap = new AsyncContextSnapshot();
      return function (...args) {
        return snap.run(() => fn.apply(this, args));
      };
    }
  }

  globalThis.AsyncLocalStorage = AsyncLocalStorage;
  globalThis.AsyncContext = {
    Variable: AsyncContextVariable,
    Snapshot: AsyncContextSnapshot,
  };

  // ---------------------------------------------------------------------------
  // Timers (setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask)
  // ---------------------------------------------------------------------------
  let _nextTimerId = 1;
  const _timers = new Map();

  function _runWithCapturedCtx(captured, fn, args) {
    const prev = __nativeGetAsyncCtx();
    __nativeSetAsyncCtx(captured);
    try {
      fn(...args);
    } finally {
      __nativeSetAsyncCtx(prev);
    }
  }

  globalThis.__mosettaFireTimer = function (id) {
    const entry = _timers.get(id);
    if (!entry) return;
    if (!entry.repeat) {
      _timers.delete(id);
    }
    _runWithCapturedCtx(entry.ctx, entry.fn, entry.args);
  };

  globalThis.setTimeout = function setTimeout(fn, delay = 0, ...args) {
    const cb = typeof fn === 'function' ? fn : new Function(String(fn));
    const ms = Math.max(0, Number(delay) || 0);
    const id = _nextTimerId++;
    const cur = __nativeGetAsyncCtx();
    _timers.set(id, {
      fn: cb,
      args,
      repeat: false,
      ctx: cur instanceof Map ? new Map(cur) : undefined,
    });
    __nativeSetTimer(id, ms, false);
    return id;
  };

  globalThis.clearTimeout = function clearTimeout(id) {
    if (_timers.delete(Number(id))) {
      __nativeClearTimer(Number(id));
    }
  };

  globalThis.setInterval = function setInterval(fn, delay = 0, ...args) {
    const cb = typeof fn === 'function' ? fn : new Function(String(fn));
    const ms = Math.max(1, Number(delay) || 0);
    const id = _nextTimerId++;
    const cur = __nativeGetAsyncCtx();
    _timers.set(id, {
      fn: cb,
      args,
      repeat: true,
      ctx: cur instanceof Map ? new Map(cur) : undefined,
    });
    __nativeSetTimer(id, ms, true);
    return id;
  };

  globalThis.clearInterval = function clearInterval(id) {
    if (_timers.delete(Number(id))) {
      __nativeClearTimer(Number(id));
    }
  };

  globalThis.queueMicrotask = function queueMicrotask(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('queueMicrotask requires a function');
    }
    Promise.resolve().then(callback);
  };

  // ---------------------------------------------------------------------------
  // AbortSignal & AbortController
  // ---------------------------------------------------------------------------
  const _abortSymbol = Symbol('abort');

  class AbortSignal extends EventTarget {
    constructor(token) {
      super();
      if (token !== _abortSymbol) {
        throw new TypeError('Illegal constructor');
      }
      this.aborted = false;
      this.reason = undefined;
      this.onabort = null;
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    _triggerAbort(reason) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason =
        reason !== undefined
          ? reason
          : new DOMException('The operation was aborted.', 'AbortError');
      const evt = new Event('abort');
      if (typeof this.onabort === 'function') {
        this.onabort.call(this, evt);
      }
      this.dispatchEvent(evt);
    }
    static abort(reason) {
      const sig = new AbortSignal(_abortSymbol);
      sig._triggerAbort(reason);
      return sig;
    }
    static timeout(milliseconds) {
      const ms = Number(milliseconds);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new TypeError('Invalid timeout');
      }
      const sig = new AbortSignal(_abortSymbol);
      setTimeout(() => {
        sig._triggerAbort(new DOMException('The operation timed out.', 'TimeoutError'));
      }, ms);
      return sig;
    }
    static any(signals) {
      const arr = Array.from(signals);
      const out = new AbortSignal(_abortSymbol);
      for (const s of arr) {
        if (!(s instanceof AbortSignal)) {
          throw new TypeError('AbortSignal.any requires AbortSignal instances');
        }
        if (s.aborted) {
          out._triggerAbort(s.reason);
          return out;
        }
      }
      for (const s of arr) {
        s.addEventListener('abort', () => out._triggerAbort(s.reason), { once: true });
      }
      return out;
    }
  }

  class AbortController {
    constructor() {
      this.signal = new AbortSignal(_abortSymbol);
    }
    abort(reason) {
      this.signal._triggerAbort(reason);
    }
  }

  globalThis.AbortSignal = AbortSignal;
  globalThis.AbortController = AbortController;

  // ---------------------------------------------------------------------------
  // atob / btoa
  // ---------------------------------------------------------------------------
  const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64_LOOKUP = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;

  globalThis.btoa = function btoa(data) {
    const str = String(data);
    let out = '';
    for (let i = 0; i < str.length; i += 3) {
      const c0 = str.charCodeAt(i);
      const c1 = i + 1 < str.length ? str.charCodeAt(i + 1) : -1;
      const c2 = i + 2 < str.length ? str.charCodeAt(i + 2) : -1;
      if (c0 > 255 || c1 > 255 || c2 > 255) {
        throw new DOMException(
          'The string to be encoded contains characters outside of the Latin1 range.',
          'InvalidCharacterError',
        );
      }
      const b0 = c0;
      const b1 = c1 === -1 ? 0 : c1;
      const b2 = c2 === -1 ? 0 : c2;
      out += B64_CHARS[b0 >> 2];
      out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
      out += c1 === -1 ? '=' : B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)];
      out += c2 === -1 ? '=' : B64_CHARS[b2 & 63];
    }
    return out;
  };

  globalThis.atob = function atob(data) {
    const cleaned = String(data).replace(/[\t\n\f\r ]+/g, '');
    if (cleaned.length % 4 === 1) {
      throw new DOMException('The string to be decoded is not correctly encoded.', 'InvalidCharacterError');
    }
    let s = cleaned;
    if (s.length % 4 !== 0) {
      s = s.padEnd(s.length + (4 - (s.length % 4)), '=');
    }
    let out = '';
    for (let i = 0; i < s.length; i += 4) {
      const ch0 = s.charCodeAt(i);
      const ch1 = s.charCodeAt(i + 1);
      const ch2 = s.charCodeAt(i + 2);
      const ch3 = s.charCodeAt(i + 3);
      if (ch0 >= 128 || ch1 >= 128 || ch2 >= 128 || ch3 >= 128) {
        throw new DOMException('Invalid character in base64', 'InvalidCharacterError');
      }
      const n0 = B64_LOOKUP[ch0];
      const n1 = B64_LOOKUP[ch1];
      const pad2 = ch2 === 61;
      const pad3 = ch3 === 61;
      const n2 = pad2 ? 0 : B64_LOOKUP[ch2];
      const n3 = pad3 ? 0 : B64_LOOKUP[ch3];
      if (n0 < 0 || n1 < 0 || (!pad2 && n2 < 0) || (!pad3 && n3 < 0) || (pad2 && !pad3)) {
        throw new DOMException('Invalid character in base64', 'InvalidCharacterError');
      }
      if ((pad2 || pad3) && i + 4 < s.length) {
        throw new DOMException('Invalid padding in base64', 'InvalidCharacterError');
      }
      out += String.fromCharCode((n0 << 2) | (n1 >> 4));
      if (!pad2) out += String.fromCharCode(((n1 & 15) << 4) | (n2 >> 2));
      if (!pad3) out += String.fromCharCode(((n2 & 3) << 6) | n3);
    }
    return out;
  };

  // ---------------------------------------------------------------------------
  // TextEncoder & TextDecoder
  // ---------------------------------------------------------------------------
  function toUint8View(input) {
    if (input == null) return new Uint8Array(0);
    if (input instanceof Uint8Array) return input;
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) {
      return new Uint8Array(input);
    }
    throw new TypeError('Expected ArrayBuffer or ArrayBufferView');
  }
  globalThis.__mosettaToUint8View = toUint8View;

  class TextEncoder {
    get encoding() {
      return 'utf-8';
    }
    encode(input = '') {
      const str = String(input);
      const bytes = [];
      for (let i = 0; i < str.length; i++) {
        let cp = str.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff) {
          if (i + 1 < str.length) {
            const lo = str.charCodeAt(i + 1);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
              i++;
            } else {
              cp = 0xfffd;
            }
          } else {
            cp = 0xfffd;
          }
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {
          cp = 0xfffd;
        }
        if (cp < 0x80) {
          bytes.push(cp);
        } else if (cp < 0x800) {
          bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        } else if (cp < 0x10000) {
          bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
          bytes.push(
            0xf0 | (cp >> 18),
            0x80 | ((cp >> 12) & 0x3f),
            0x80 | ((cp >> 6) & 0x3f),
            0x80 | (cp & 0x3f),
          );
        }
      }
      return new Uint8Array(bytes);
    }
    encodeInto(source, destination) {
      if (!(destination instanceof Uint8Array)) {
        throw new TypeError('destination must be a Uint8Array');
      }
      const str = String(source);
      let read = 0;
      let written = 0;
      const cap = destination.length;
      for (let i = 0; i < str.length; i++) {
        let cp = str.charCodeAt(i);
        let units = 1;
        if (cp >= 0xd800 && cp <= 0xdbff) {
          if (i + 1 < str.length) {
            const lo = str.charCodeAt(i + 1);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
              units = 2;
            } else {
              cp = 0xfffd;
            }
          } else {
            cp = 0xfffd;
          }
        } else if (cp >= 0xdc00 && cp <= 0xdfff) {
          cp = 0xfffd;
        }
        const need = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
        if (written + need > cap) break;
        if (need === 1) {
          destination[written++] = cp;
        } else if (need === 2) {
          destination[written++] = 0xc0 | (cp >> 6);
          destination[written++] = 0x80 | (cp & 0x3f);
        } else if (need === 3) {
          destination[written++] = 0xe0 | (cp >> 12);
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f);
          destination[written++] = 0x80 | (cp & 0x3f);
        } else {
          destination[written++] = 0xf0 | (cp >> 18);
          destination[written++] = 0x80 | ((cp >> 12) & 0x3f);
          destination[written++] = 0x80 | ((cp >> 6) & 0x3f);
          destination[written++] = 0x80 | (cp & 0x3f);
        }
        read += units;
        if (units === 2) i++;
      }
      return { read, written };
    }
  }

  class TextDecoder {
    #id;
    constructor(label = 'utf-8', options = {}) {
      const fatal = Boolean(options?.fatal);
      const ignoreBOM = Boolean(options?.ignoreBOM);
      try {
        const res = JSON.parse(__nativeDecoderCreate(String(label), fatal, ignoreBOM, this));
        this.#id = res.id;
        this.encoding = res.encoding;
        this.fatal = fatal;
        this.ignoreBOM = ignoreBOM;
      } catch (e) {
        throw makeNativeError(e);
      }
    }
    decode(input, options = {}) {
      const view = toUint8View(input);
      const stream = Boolean(options?.stream);
      try {
        return __nativeDecoderDecode(this.#id, view, stream, this);
      } catch (e) {
        throw makeNativeError(e);
      }
    }
  }

  globalThis.TextEncoder = TextEncoder;
  globalThis.TextDecoder = TextDecoder;

  // ---------------------------------------------------------------------------
  // URLSearchParams, URL, URLPattern
  // ---------------------------------------------------------------------------
  const _te = new TextEncoder();
  const _td = new TextDecoder();

  function encodeFormComponent(str) {
    const bytes = _te.encode(String(str));
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 0x20) {
        out += '+';
      } else if (
        b === 0x2a || b === 0x2d || b === 0x2e || b === 0x5f ||
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a)
      ) {
        out += String.fromCharCode(b);
      } else {
        out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
      }
    }
    return out;
  }

  function decodeFormComponent(str) {
    const replaced = str.replace(/\+/g, ' ');
    const bytes = [];
    for (let i = 0; i < replaced.length; i++) {
      if (replaced[i] === '%' && i + 2 < replaced.length) {
        const hex = replaced.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16));
          i += 2;
          continue;
        }
      }
      const encoded = _te.encode(replaced[i]);
      for (let j = 0; j < encoded.length; j++) bytes.push(encoded[j]);
    }
    return _td.decode(new Uint8Array(bytes));
  }

  class URLSearchParams {
    constructor(init = '') {
      this._list = [];
      this._url = null;
      if (init instanceof URLSearchParams) {
        for (const [k, v] of init._list) this._list.push([k, v]);
      } else if (typeof init === 'string') {
        this._parseString(init);
      } else if (Array.isArray(init)) {
        for (const pair of init) {
          if (!Array.isArray(pair) || pair.length !== 2) {
            throw new TypeError('URLSearchParams tuple must have length 2');
          }
          this._list.push([String(pair[0]), String(pair[1])]);
        }
      } else if (init && typeof init === 'object') {
        if (typeof init[Symbol.iterator] === 'function') {
          for (const pair of init) {
            const arr = Array.from(pair);
            if (arr.length !== 2) throw new TypeError('URLSearchParams tuple must have length 2');
            this._list.push([String(arr[0]), String(arr[1])]);
          }
        } else {
          for (const [k, v] of Object.entries(init)) {
            this._list.push([String(k), String(v)]);
          }
        }
      }
    }
    _parseString(str) {
      this._list = [];
      const s = str.startsWith('?') ? str.slice(1) : str;
      if (!s) return;
      for (const part of s.split('&')) {
        if (!part) continue;
        const eq = part.indexOf('=');
        if (eq === -1) {
          this._list.push([decodeFormComponent(part), '']);
        } else {
          this._list.push([
            decodeFormComponent(part.slice(0, eq)),
            decodeFormComponent(part.slice(eq + 1)),
          ]);
        }
      }
    }
    _syncUrl() {
      if (this._url) {
        const serialized = this.toString();
        this._url._mutate('search', serialized ? '?' + serialized : '');
      }
    }
    get size() {
      return this._list.length;
    }
    append(name, value) {
      this._list.push([String(name), String(value)]);
      this._syncUrl();
    }
    delete(name, value) {
      const k = String(name);
      const hasVal = arguments.length >= 2 && value !== undefined;
      const v = hasVal ? String(value) : undefined;
      this._list = this._list.filter(([ek, ev]) => (ek !== k) || (hasVal && ev !== v));
      this._syncUrl();
    }
    get(name) {
      const k = String(name);
      for (const [ek, ev] of this._list) {
        if (ek === k) return ev;
      }
      return null;
    }
    getAll(name) {
      const k = String(name);
      return this._list.filter(([ek]) => ek === k).map(([, ev]) => ev);
    }
    has(name, value) {
      const k = String(name);
      const hasVal = arguments.length >= 2 && value !== undefined;
      const v = hasVal ? String(value) : undefined;
      return this._list.some(([ek, ev]) => ek === k && (!hasVal || ev === v));
    }
    set(name, value) {
      const k = String(name);
      const v = String(value);
      let found = false;
      const next = [];
      for (const pair of this._list) {
        if (pair[0] === k) {
          if (!found) {
            next.push([k, v]);
            found = true;
          }
        } else {
          next.push(pair);
        }
      }
      if (!found) next.push([k, v]);
      this._list = next;
      this._syncUrl();
    }
    sort() {
      this._list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      this._syncUrl();
    }
    toString() {
      return this._list
        .map(([k, v]) => encodeFormComponent(k) + '=' + encodeFormComponent(v))
        .join('&');
    }
    *entries() {
      for (const pair of this._list) yield [pair[0], pair[1]];
    }
    *keys() {
      for (const [k] of this._list) yield k;
    }
    *values() {
      for (const [, v] of this._list) yield v;
    }
    forEach(cb, thisArg) {
      for (const [k, v] of this._list) cb.call(thisArg, v, k, this);
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }

  class URL {
    constructor(input, base) {
      try {
        const parts = JSON.parse(
          __nativeUrlParse(String(input), base !== undefined ? String(base) : null),
        );
        this._parts = parts;
      } catch (e) {
        throw makeNativeError(e);
      }
      this._searchParams = new URLSearchParams(this._parts.search);
      this._searchParams._url = this;
    }
    _mutate(field, value) {
      try {
        this._parts = JSON.parse(__nativeUrlMutate(this._parts.href, field, String(value)));
      } catch (e) {
        if (field === 'href') throw makeNativeError(e);
      }
    }
    get href() { return this._parts.href; }
    set href(v) {
      this._mutate('href', v);
      this._searchParams._parseString(this._parts.search);
    }
    get origin() { return this._parts.origin; }
    get protocol() { return this._parts.protocol; }
    set protocol(v) { this._mutate('protocol', v); }
    get username() { return this._parts.username; }
    set username(v) { this._mutate('username', v); }
    get password() { return this._parts.password; }
    set password(v) { this._mutate('password', v); }
    get host() { return this._parts.host; }
    set host(v) { this._mutate('host', v); }
    get hostname() { return this._parts.hostname; }
    set hostname(v) { this._mutate('hostname', v); }
    get port() { return this._parts.port; }
    set port(v) { this._mutate('port', v); }
    get pathname() { return this._parts.pathname; }
    set pathname(v) { this._mutate('pathname', v); }
    get search() { return this._parts.search; }
    set search(v) {
      this._mutate('search', v);
      this._searchParams._parseString(this._parts.search);
    }
    get hash() { return this._parts.hash; }
    set hash(v) { this._mutate('hash', v); }
    get searchParams() { return this._searchParams; }
    toString() { return this._parts.href; }
    toJSON() { return this._parts.href; }
    static canParse(input, base) {
      try {
        __nativeUrlParse(String(input), base !== undefined ? String(base) : null);
        return true;
      } catch {
        return false;
      }
    }
    static parse(input, base) {
      try {
        return new URL(input, base);
      } catch {
        return null;
      }
    }
  }

  class URLPattern {
    constructor(input = {}, baseURLOrOptions, maybeOptions) {
      let base_url = null;
      let options = {};
      if (typeof baseURLOrOptions === 'string') {
        base_url = baseURLOrOptions;
        options = maybeOptions || {};
      } else if (baseURLOrOptions && typeof baseURLOrOptions === 'object') {
        options = baseURLOrOptions;
      }
      this._payload = JSON.stringify({
        init: typeof input === 'string' ? input : { ...input },
        base_url,
        ignore_case: Boolean(options?.ignoreCase),
      });
      try {
        const compiled = JSON.parse(__nativeUrlPatternCompile(this._payload));
        this.protocol = compiled.protocol;
        this.username = compiled.username;
        this.password = compiled.password;
        this.hostname = compiled.hostname;
        this.port = compiled.port;
        this.pathname = compiled.pathname;
        this.search = compiled.search;
        this.hash = compiled.hash;
      } catch (e) {
        throw makeNativeError(e);
      }
    }
    exec(input, baseURL) {
      const str = typeof input === 'string' ? input : (input instanceof URL ? input.href : String(input));
      try {
        return JSON.parse(
          __nativeUrlPatternExec(this._payload, str, baseURL !== undefined ? String(baseURL) : null),
        );
      } catch (e) {
        throw makeNativeError(e);
      }
    }
    test(input, baseURL) {
      return this.exec(input, baseURL) !== null;
    }
  }

  globalThis.URLSearchParams = URLSearchParams;
  globalThis.URL = URL;
  globalThis.URLPattern = URLPattern;

  // ---------------------------------------------------------------------------
  // structuredClone (V8 ValueSerializer + Blob/ReadableStream support)
  // ---------------------------------------------------------------------------
  globalThis.structuredClone = function structuredClone(value, options) {
    const transfer = options?.transfer ? Array.from(options.transfer) : [];
    // Fast path for top-level Blob/File or ReadableStream transfer
    if (typeof globalThis.Blob === 'function' && value instanceof globalThis.Blob) {
      if (typeof globalThis.File === 'function' && value instanceof globalThis.File) {
        return new globalThis.File([value._bytes.slice()], value.name, {
          type: value.type,
          lastModified: value.lastModified,
        });
      }
      return new globalThis.Blob([value._bytes.slice()], { type: value.type });
    }
    if (
      typeof globalThis.ReadableStream === 'function' &&
      value instanceof globalThis.ReadableStream
    ) {
      if (!transfer.includes(value)) {
        throw new DOMException('ReadableStream must be in transfer list', 'DataCloneError');
      }
      if (value.locked) {
        throw new DOMException('Cannot transfer locked ReadableStream', 'DataCloneError');
      }
      const reader = value.getReader();
      return new globalThis.ReadableStream({
        async pull(controller) {
          const { value: chunk, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(chunk);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
    }
    try {
      return __nativeStructuredClone(value, transfer);
    } catch (e) {
      throw makeNativeError(e);
    }
  };
})(globalThis);
