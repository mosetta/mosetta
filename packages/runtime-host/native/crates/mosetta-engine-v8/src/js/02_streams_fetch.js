// Mosetta V8 Engine — Web API Bootstrap Part 2:
// WHATWG Streams (ReadableStream/WritableStream/TransformStream + BYOB + tee + pipeTo),
// TextEncoderStream/TextDecoderStream, CompressionStream/DecompressionStream,
// Blob/File/FormData, Headers/Request/Response.
(function (globalThis) {
  'use strict';

  const { __nativeCompressCreate, __nativeCompressWrite, __nativeCompressFinish } = globalThis;
  const makeNativeError = globalThis.__mosettaMakeError;
  const toUint8View = globalThis.__mosettaToUint8View;

  // ---------------------------------------------------------------------------
  // Queuing Strategies
  // ---------------------------------------------------------------------------
  class ByteLengthQueuingStrategy {
    constructor(init) {
      if (!init || typeof init !== 'object' || !('highWaterMark' in init)) {
        throw new TypeError('ByteLengthQueuingStrategy requires highWaterMark');
      }
      this.highWaterMark = Number(init.highWaterMark);
    }
    size(chunk) {
      return chunk?.byteLength ?? 0;
    }
  }

  class CountQueuingStrategy {
    constructor(init) {
      if (!init || typeof init !== 'object' || !('highWaterMark' in init)) {
        throw new TypeError('CountQueuingStrategy requires highWaterMark');
      }
      this.highWaterMark = Number(init.highWaterMark);
    }
    size() {
      return 1;
    }
  }

  globalThis.ByteLengthQueuingStrategy = ByteLengthQueuingStrategy;
  globalThis.CountQueuingStrategy = CountQueuingStrategy;

  // ---------------------------------------------------------------------------
  // ReadableStream (Default + Byte/BYOB + tee + pipeTo + pipeThrough + asyncIter)
  // ---------------------------------------------------------------------------
  class ReadableStreamBYOBRequest {
    constructor(controller, view) {
      this._controller = controller;
      this._view = view;
      this._responded = false;
    }
    get view() {
      return this._view;
    }
    respond(bytesWritten) {
      if (this._responded) throw new TypeError('BYOB request already responded');
      this._responded = true;
      const n = Number(bytesWritten);
      if (!Number.isInteger(n) || n < 0 || n > this._view.byteLength) {
        throw new RangeError('Invalid bytesWritten');
      }
      const out = new Uint8Array(this._view.buffer, this._view.byteOffset, n);
      this._controller._fulfillByob(out);
    }
    respondWithNewView(view) {
      if (this._responded) throw new TypeError('BYOB request already responded');
      this._responded = true;
      if (!ArrayBuffer.isView(view)) throw new TypeError('Expected ArrayBufferView');
      this._controller._fulfillByob(view);
    }
  }

  class ReadableStreamDefaultController {
    constructor(stream, source, strategy) {
      this._stream = stream;
      this._source = source || {};
      this._isBytes = source?.type === 'bytes';
      this._hwm =
        strategy && strategy.highWaterMark !== undefined
          ? Number(strategy.highWaterMark)
          : this._isBytes ? 0 : 1;
      this._sizeFn = typeof strategy?.size === 'function' ? strategy.size : null;
      this._queue = [];
      this._queueTotalSize = 0;
      this._started = false;
      this._closeRequested = false;
      this._pulling = false;
      this._pullAgain = false;
      this._byobRequest = null;
    }
    get desiredSize() {
      if (this._stream._state === 'errored') return null;
      if (this._stream._state === 'closed') return 0;
      return this._hwm - this._queueTotalSize;
    }
    get byobRequest() {
      if (!this._isBytes) return undefined;
      if (!this._byobRequest && this._stream._pendingByobReads.length > 0) {
        const req = this._stream._pendingByobReads[0];
        this._byobRequest = new ReadableStreamBYOBRequest(this, req.view);
      }
      return this._byobRequest;
    }
    _fulfillByob(view) {
      this._byobRequest = null;
      const req = this._stream._pendingByobReads.shift();
      if (req) {
        req.resolve({ value: view, done: false });
      }
    }
    enqueue(chunk) {
      if (this._closeRequested || this._stream._state !== 'readable') {
        throw new TypeError('Cannot enqueue into a closed or errored stream');
      }
      let item = chunk;
      if (this._isBytes) {
        if (!ArrayBuffer.isView(chunk)) {
          throw new TypeError('Byte stream chunks must be ArrayBufferView');
        }
        const raw = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        item = raw.slice();
        // Spec: byte stream enqueue transfers ownership of the underlying ArrayBuffer
        try {
          if (typeof chunk.buffer.transfer === 'function' && !chunk.buffer.detached) {
            chunk.buffer.transfer();
          }
        } catch {
          // ignore non-detachable buffers
        }
        // Fulfill pending BYOB reader immediately if one is waiting
        if (this._stream._pendingByobReads.length > 0) {
          const req = this._stream._pendingByobReads.shift();
          this._byobRequest = null;
          const target = new Uint8Array(req.view.buffer, req.view.byteOffset, req.view.byteLength);
          const copyLen = Math.min(target.byteLength, item.byteLength);
          target.set(item.subarray(0, copyLen), 0);
          const outView = new req.view.constructor(
            req.view.buffer,
            req.view.byteOffset,
            Math.floor(copyLen / (req.view.BYTES_PER_ELEMENT || 1)),
          );
          if (copyLen < item.byteLength) {
            const rem = item.subarray(copyLen);
            this._queue.unshift({ value: rem, size: rem.byteLength });
            this._queueTotalSize += rem.byteLength;
          }
          req.resolve({ value: outView, done: false });
          return;
        }
      }
      if (this._stream._pendingReads.length > 0) {
        const req = this._stream._pendingReads.shift();
        req.resolve({ value: item, done: false });
        return;
      }
      const size = this._isBytes
        ? item.byteLength
        : this._sizeFn
          ? Number(this._sizeFn(item)) || 0
          : 1;
      this._queue.push({ value: item, size });
      this._queueTotalSize += size;
    }
    close() {
      if (this._closeRequested || this._stream._state !== 'readable') return;
      this._closeRequested = true;
      if (this._queue.length === 0) {
        this._stream._close();
      }
    }
    error(e) {
      this._queue.length = 0;
      this._queueTotalSize = 0;
      this._stream._error(e);
    }
    _pullIfNeeded() {
      if (!this._started || this._closeRequested || this._stream._state !== 'readable') return;
      const shouldPull =
        this._stream._pendingReads.length > 0 ||
        this._stream._pendingByobReads.length > 0 ||
        (this.desiredSize !== null && this.desiredSize > 0);
      if (!shouldPull) return;
      if (this._pulling) {
        this._pullAgain = true;
        return;
      }
      if (typeof this._source.pull !== 'function') return;
      this._pulling = true;
      Promise.resolve()
        .then(() => this._source.pull(this))
        .then(
          () => {
            this._pulling = false;
            if (this._pullAgain) {
              this._pullAgain = false;
              this._pullIfNeeded();
            }
          },
          (err) => {
            this._pulling = false;
            this.error(err);
          },
        );
    }
  }

  class ReadableStreamDefaultReader {
    constructor(stream) {
      if (!(stream instanceof ReadableStream)) throw new TypeError('Expected ReadableStream');
      if (stream.locked) throw new TypeError('ReadableStream is locked');
      this._stream = stream;
      stream._reader = this;
      this._closed = Promise.withResolvers();
      if (stream._state === 'closed') {
        this._closed.resolve(undefined);
      } else if (stream._state === 'errored') {
        this._closed.reject(stream._storedError);
        this._closed.promise.catch(() => {});
      }
    }
    get closed() {
      return this._closed.promise;
    }
    read() {
      if (!this._stream) return Promise.reject(new TypeError('Reader has been released'));
      const s = this._stream;
      const c = s._controller;
      if (c._queue.length > 0) {
        const entry = c._queue.shift();
        c._queueTotalSize = Math.max(0, c._queueTotalSize - entry.size);
        if (c._closeRequested && c._queue.length === 0) {
          s._close();
        } else {
          c._pullIfNeeded();
        }
        return Promise.resolve({ value: entry.value, done: false });
      }
      if (s._state === 'closed') return Promise.resolve({ value: undefined, done: true });
      if (s._state === 'errored') return Promise.reject(s._storedError);
      const deferred = Promise.withResolvers();
      s._pendingReads.push(deferred);
      c._pullIfNeeded();
      return deferred.promise;
    }
    cancel(reason) {
      if (!this._stream) return Promise.reject(new TypeError('Reader has been released'));
      return this._stream._cancel(reason);
    }
    releaseLock() {
      if (!this._stream) return;
      if (this._stream._pendingReads.length > 0) {
        for (const p of this._stream._pendingReads.splice(0)) {
          p.reject(new TypeError('Reader lock released'));
        }
      }
      this._stream._reader = null;
      this._stream = null;
    }
  }

  class ReadableStreamBYOBReader {
    constructor(stream) {
      if (!(stream instanceof ReadableStream)) throw new TypeError('Expected ReadableStream');
      if (!stream._controller._isBytes) throw new TypeError('BYOB reader requires a byte stream');
      if (stream.locked) throw new TypeError('ReadableStream is locked');
      this._stream = stream;
      stream._reader = this;
      this._closed = Promise.withResolvers();
      if (stream._state === 'closed') {
        this._closed.resolve(undefined);
      } else if (stream._state === 'errored') {
        this._closed.reject(stream._storedError);
        this._closed.promise.catch(() => {});
      }
    }
    get closed() {
      return this._closed.promise;
    }
    read(view) {
      if (!this._stream) return Promise.reject(new TypeError('Reader has been released'));
      if (!ArrayBuffer.isView(view) || view.byteLength === 0) {
        return Promise.reject(new TypeError('BYOB read requires a non-empty ArrayBufferView'));
      }
      const s = this._stream;
      const c = s._controller;
      if (c._queue.length > 0) {
        const target = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        let written = 0;
        while (written < target.byteLength && c._queue.length > 0) {
          const head = c._queue[0];
          const bytes = head.value;
          const take = Math.min(target.byteLength - written, bytes.byteLength);
          target.set(bytes.subarray(0, take), written);
          written += take;
          if (take < bytes.byteLength) {
            head.value = bytes.subarray(take);
            head.size -= take;
            c._queueTotalSize = Math.max(0, c._queueTotalSize - take);
          } else {
            c._queue.shift();
            c._queueTotalSize = Math.max(0, c._queueTotalSize - head.size);
          }
        }
        const outView = new view.constructor(
          view.buffer,
          view.byteOffset,
          Math.floor(written / (view.BYTES_PER_ELEMENT || 1)),
        );
        if (c._closeRequested && c._queue.length === 0) {
          s._close();
        } else {
          c._pullIfNeeded();
        }
        return Promise.resolve({ value: outView, done: false });
      }
      if (s._state === 'closed') {
        const empty = new view.constructor(view.buffer, view.byteOffset, 0);
        return Promise.resolve({ value: empty, done: true });
      }
      if (s._state === 'errored') return Promise.reject(s._storedError);
      const deferred = Promise.withResolvers();
      s._pendingByobReads.push({ view, resolve: deferred.resolve, reject: deferred.reject });
      c._pullIfNeeded();
      return deferred.promise;
    }
    cancel(reason) {
      if (!this._stream) return Promise.reject(new TypeError('Reader has been released'));
      return this._stream._cancel(reason);
    }
    releaseLock() {
      if (!this._stream) return;
      this._stream._reader = null;
      this._stream = null;
    }
  }

  class ReadableStream {
    constructor(underlyingSource = {}, strategy = {}) {
      this._state = 'readable';
      this._storedError = undefined;
      this._reader = null;
      this._pendingReads = [];
      this._pendingByobReads = [];
      this._controller = new ReadableStreamDefaultController(this, underlyingSource, strategy);

      const startFn = underlyingSource?.start;
      let startResult;
      try {
        startResult =
          typeof startFn === 'function' ? startFn.call(underlyingSource, this._controller) : undefined;
      } catch (err) {
        this._controller.error(err);
        return;
      }
      Promise.resolve(startResult).then(
        () => {
          this._controller._started = true;
          this._controller._pullIfNeeded();
        },
        (err) => this._controller.error(err),
      );
    }
    get locked() {
      return this._reader !== null;
    }
    _close() {
      if (this._state !== 'readable') return;
      this._state = 'closed';
      for (const p of this._pendingReads.splice(0)) {
        p.resolve({ value: undefined, done: true });
      }
      for (const req of this._pendingByobReads.splice(0)) {
        const empty = new req.view.constructor(req.view.buffer, req.view.byteOffset, 0);
        req.resolve({ value: empty, done: true });
      }
      this._reader?._closed.resolve(undefined);
    }
    _error(err) {
      if (this._state !== 'readable') return;
      this._state = 'errored';
      this._storedError = err;
      for (const p of this._pendingReads.splice(0)) {
        p.reject(err);
      }
      for (const req of this._pendingByobReads.splice(0)) {
        req.reject(err);
      }
      if (this._reader) {
        this._reader._closed.reject(err);
        this._reader._closed.promise.catch(() => {});
      }
    }
    _cancel(reason) {
      if (this._state === 'closed') return Promise.resolve(undefined);
      if (this._state === 'errored') return Promise.reject(this._storedError);
      this._controller._queue.length = 0;
      this._controller._queueTotalSize = 0;
      this._close();
      const cancelFn = this._controller._source?.cancel;
      if (typeof cancelFn === 'function') {
        try {
          return Promise.resolve(cancelFn.call(this._controller._source, reason)).then(() => undefined);
        } catch (e) {
          return Promise.reject(e);
        }
      }
      return Promise.resolve(undefined);
    }
    cancel(reason) {
      if (this.locked) return Promise.reject(new TypeError('Cannot cancel a locked ReadableStream'));
      return this._cancel(reason);
    }
    getReader(options) {
      if (options?.mode === 'byob') {
        return new ReadableStreamBYOBReader(this);
      }
      return new ReadableStreamDefaultReader(this);
    }
    tee() {
      const reader = this.getReader();
      let reading = false;
      let closedOrErrored = false;
      let canceled1 = false;
      let canceled2 = false;
      let reason1;
      let reason2;
      let ctrl1;
      let ctrl2;
      const cancelPromise = Promise.withResolvers();

      function pull() {
        if (reading || closedOrErrored) return;
        reading = true;
        reader.read().then(
          ({ value, done }) => {
            reading = false;
            if (done) {
              closedOrErrored = true;
              if (!canceled1) ctrl1.close();
              if (!canceled2) ctrl2.close();
              cancelPromise.resolve(undefined);
              return;
            }
            if (!canceled1) ctrl1.enqueue(value);
            if (!canceled2) ctrl2.enqueue(value);
          },
          (err) => {
            reading = false;
            closedOrErrored = true;
            if (!canceled1) ctrl1.error(err);
            if (!canceled2) ctrl2.error(err);
            cancelPromise.resolve(undefined);
          },
        );
      }

      const branch1 = new ReadableStream({
        start(c) { ctrl1 = c; },
        pull,
        cancel(reason) {
          canceled1 = true;
          reason1 = reason;
          if (canceled2) {
            const p = reader.cancel([reason1, reason2]);
            p.then(() => cancelPromise.resolve(undefined), (e) => cancelPromise.reject(e));
            return p;
          }
          return cancelPromise.promise;
        },
      });
      const branch2 = new ReadableStream({
        start(c) { ctrl2 = c; },
        pull,
        cancel(reason) {
          canceled2 = true;
          reason2 = reason;
          if (canceled1) {
            const p = reader.cancel([reason1, reason2]);
            p.then(() => cancelPromise.resolve(undefined), (e) => cancelPromise.reject(e));
            return p;
          }
          return cancelPromise.promise;
        },
      });
      return [branch1, branch2];
    }
    async pipeTo(destination, options = {}) {
      if (!(destination instanceof WritableStream)) {
        throw new TypeError('pipeTo destination must be a WritableStream');
      }
      if (this.locked || destination.locked) {
        throw new TypeError('Cannot pipe locked stream');
      }
      const preventClose = Boolean(options?.preventClose);
      const preventAbort = Boolean(options?.preventAbort);
      const preventCancel = Boolean(options?.preventCancel);
      const signal = options?.signal;

      const reader = this.getReader();
      const writer = destination.getWriter();

      let aborted = false;
      let abortReason;
      let onAbort;
      const abortDeferred = Promise.withResolvers();
      if (signal) {
        if (signal.aborted) {
          aborted = true;
          abortReason = signal.reason;
          try {
            if (!preventCancel) await reader.cancel(abortReason);
          } catch {}
          try {
            if (!preventAbort) await writer.abort(abortReason);
          } catch {}
          reader.releaseLock();
          writer.releaseLock();
          throw abortReason;
        }
        onAbort = () => {
          aborted = true;
          abortReason = signal.reason;
          abortDeferred.resolve(abortReason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        for (;;) {
          if (aborted) throw abortReason;
          const raceItems = [reader.read()];
          if (signal) raceItems.push(abortDeferred.promise.then(() => ({ _aborted: true })));
          const res = await Promise.race(raceItems);
          if (res._aborted || aborted) {
            if (!preventCancel) await reader.cancel(abortReason);
            if (!preventAbort) await writer.abort(abortReason);
            throw abortReason;
          }
          if (res.done) {
            if (!preventClose) await writer.close();
            break;
          }
          try {
            await writer.ready;
            await writer.write(res.value);
          } catch (sinkErr) {
            if (!preventCancel) {
              try { await reader.cancel(sinkErr); } catch {}
            }
            throw sinkErr;
          }
        }
      } catch (err) {
        if (!aborted && !preventAbort && destination._state === 'writable') {
          try { await writer.abort(err); } catch {}
        }
        throw err;
      } finally {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        reader.releaseLock();
        writer.releaseLock();
      }
    }
    pipeThrough(transform, options) {
      if (!transform || !transform.readable || !transform.writable) {
        throw new TypeError('pipeThrough requires { readable, writable }');
      }
      this.pipeTo(transform.writable, options).catch(() => {});
      return transform.readable;
    }
    async *values(options = {}) {
      const preventCancel = Boolean(options?.preventCancel);
      const reader = this.getReader();
      let doneReading = false;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            doneReading = true;
            return;
          }
          yield value;
        }
      } finally {
        if (!doneReading && !preventCancel) {
          try { await reader.cancel(); } catch {}
        }
        reader.releaseLock();
      }
    }
    [Symbol.asyncIterator](options) {
      return this.values(options);
    }
    static from(asyncIterable) {
      const iter =
        typeof asyncIterable?.[Symbol.asyncIterator] === 'function'
          ? asyncIterable[Symbol.asyncIterator]()
          : typeof asyncIterable?.[Symbol.iterator] === 'function'
            ? asyncIterable[Symbol.iterator]()
            : null;
      if (!iter) throw new TypeError('ReadableStream.from requires an iterable');
      return new ReadableStream({
        async pull(controller) {
          const { value, done } = await iter.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel(reason) {
          if (typeof iter.return === 'function') await iter.return(reason);
        },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // WritableStream
  // ---------------------------------------------------------------------------
  class WritableStreamDefaultController {
    constructor(stream, sink, strategy) {
      this._stream = stream;
      this._sink = sink || {};
      this._hwm = strategy && strategy.highWaterMark !== undefined ? Number(strategy.highWaterMark) : 1;
      this._sizeFn = typeof strategy?.size === 'function' ? strategy.size : null;
      this._queue = [];
      this._queueTotalSize = 0;
      this._inFlight = false;
      this._abortController = new AbortController();
      this.signal = this._abortController.signal;
    }
    error(e) {
      this._stream._error(e);
    }
  }

  class WritableStreamDefaultWriter {
    constructor(stream) {
      if (!(stream instanceof WritableStream)) throw new TypeError('Expected WritableStream');
      if (stream.locked) throw new TypeError('WritableStream is locked');
      this._stream = stream;
      stream._writer = this;
      this._closed = Promise.withResolvers();
      this._ready = Promise.withResolvers();
      this._updateReady();
      if (stream._state === 'closed') this._closed.resolve(undefined);
      else if (stream._state === 'errored') {
        this._closed.reject(stream._storedError);
        this._closed.promise.catch(() => {});
      }
    }
    get closed() {
      return this._closed.promise;
    }
    get ready() {
      return this._ready.promise;
    }
    get desiredSize() {
      if (!this._stream) throw new TypeError('Writer released');
      if (this._stream._state === 'errored') return null;
      if (this._stream._state === 'closed') return 0;
      return this._stream._controller._hwm - this._stream._controller._queueTotalSize;
    }
    _updateReady() {
      if (!this._stream) return;
      if (this._stream._state === 'errored') {
        this._ready = Promise.withResolvers();
        this._ready.reject(this._stream._storedError);
        this._ready.promise.catch(() => {});
        return;
      }
      const ds = this.desiredSize;
      if (ds !== null && ds > 0) {
        this._ready.resolve(undefined);
      } else {
        this._ready = Promise.withResolvers();
      }
    }
    write(chunk) {
      if (!this._stream) return Promise.reject(new TypeError('Writer released'));
      return this._stream._write(chunk);
    }
    close() {
      if (!this._stream) return Promise.reject(new TypeError('Writer released'));
      return this._stream._close();
    }
    abort(reason) {
      if (!this._stream) return Promise.reject(new TypeError('Writer released'));
      return this._stream._abort(reason);
    }
    releaseLock() {
      if (!this._stream) return;
      this._stream._writer = null;
      this._stream = null;
    }
  }

  class WritableStream {
    constructor(underlyingSink = {}, strategy = {}) {
      this._state = 'writable';
      this._storedError = undefined;
      this._writer = null;
      this._controller = new WritableStreamDefaultController(this, underlyingSink, strategy);
      this._started = Promise.resolve().then(() =>
        typeof underlyingSink?.start === 'function'
          ? underlyingSink.start(this._controller)
          : undefined,
      );
      this._started.catch((err) => this._error(err));
    }
    get locked() {
      return this._writer !== null;
    }
    getWriter() {
      return new WritableStreamDefaultWriter(this);
    }
    _error(err) {
      if (this._state === 'errored' || this._state === 'closed') return;
      this._state = 'errored';
      this._storedError = err;
      for (const item of this._controller._queue.splice(0)) {
        item.deferred.reject(err);
      }
      this._controller._queueTotalSize = 0;
      if (this._writer) {
        this._writer._closed.reject(err);
        this._writer._closed.promise.catch(() => {});
        this._writer._updateReady();
      }
    }
    _write(chunk) {
      if (this._state !== 'writable') {
        return Promise.reject(this._storedError ?? new TypeError('Stream is not writable'));
      }
      const c = this._controller;
      const size = c._sizeFn ? Number(c._sizeFn(chunk)) || 0 : 1;
      const deferred = Promise.withResolvers();
      c._queue.push({ type: 'write', chunk, size, deferred });
      c._queueTotalSize += size;
      this._writer?._updateReady();
      this._advanceQueue();
      return deferred.promise;
    }
    _close() {
      if (this._state === 'closed') return Promise.resolve(undefined);
      if (this._state !== 'writable') {
        return Promise.reject(this._storedError ?? new TypeError('Stream cannot be closed'));
      }
      const deferred = Promise.withResolvers();
      this._controller._queue.push({ type: 'close', size: 0, deferred });
      this._advanceQueue();
      return deferred.promise;
    }
    _abort(reason) {
      if (this._state === 'closed') return Promise.resolve(undefined);
      if (this._state === 'errored') return Promise.resolve(undefined);
      this._controller._abortController.abort(reason);
      this._error(reason);
      const abortFn = this._controller._sink?.abort;
      if (typeof abortFn === 'function') {
        try {
          return Promise.resolve(abortFn.call(this._controller._sink, reason)).then(() => undefined);
        } catch (e) {
          return Promise.reject(e);
        }
      }
      return Promise.resolve(undefined);
    }
    abort(reason) {
      if (this.locked) return Promise.reject(new TypeError('Cannot abort locked WritableStream'));
      return this._abort(reason);
    }
    close() {
      if (this.locked) return Promise.reject(new TypeError('Cannot close locked WritableStream'));
      return this._close();
    }
    _advanceQueue() {
      const c = this._controller;
      if (c._inFlight || c._queue.length === 0) return;
      c._inFlight = true;
      const item = c._queue[0];
      this._started
        .then(() => {
          if (this._state !== 'writable') throw this._storedError ?? new TypeError('Stream errored');
          if (item.type === 'write') {
            if (typeof c._sink.write === 'function') {
              return c._sink.write(item.chunk, c);
            }
          } else if (item.type === 'close') {
            if (typeof c._sink.close === 'function') {
              return c._sink.close();
            }
          }
        })
        .then(
          () => {
            c._queue.shift();
            c._queueTotalSize = Math.max(0, c._queueTotalSize - item.size);
            c._inFlight = false;
            if (item.type === 'close') {
              this._state = 'closed';
              this._writer?._closed.resolve(undefined);
            } else {
              this._writer?._updateReady();
            }
            item.deferred.resolve(undefined);
            this._advanceQueue();
          },
          (err) => {
            c._inFlight = false;
            this._error(err);
            item.deferred.reject(err);
          },
        );
    }
  }

  // ---------------------------------------------------------------------------
  // TransformStream
  // ---------------------------------------------------------------------------
  class TransformStreamDefaultController {
    constructor(readableCtrl) {
      this._readableCtrl = readableCtrl;
    }
    get desiredSize() {
      return this._readableCtrl.desiredSize;
    }
    enqueue(chunk) {
      this._readableCtrl.enqueue(chunk);
    }
    error(reason) {
      this._readableCtrl.error(reason);
    }
    terminate() {
      this._readableCtrl.close();
    }
  }

  class TransformStream {
    constructor(transformer = {}, writableStrategy = {}, readableStrategy = {}) {
      let readableCtrl;
      this.readable = new ReadableStream(
        {
          start(c) {
            readableCtrl = c;
          },
        },
        readableStrategy,
      );
      const tCtrl = new TransformStreamDefaultController(readableCtrl);
      this.writable = new WritableStream(
        {
          start() {
            if (typeof transformer?.start === 'function') {
              return transformer.start(tCtrl);
            }
          },
          async write(chunk) {
            try {
              if (typeof transformer?.transform === 'function') {
                await transformer.transform(chunk, tCtrl);
              } else {
                tCtrl.enqueue(chunk);
              }
            } catch (err) {
              tCtrl.error(err);
              throw err;
            }
          },
          async close() {
            try {
              if (typeof transformer?.flush === 'function') {
                await transformer.flush(tCtrl);
              }
              readableCtrl.close();
            } catch (err) {
              tCtrl.error(err);
              throw err;
            }
          },
          abort(reason) {
            readableCtrl.error(reason);
          },
        },
        writableStrategy,
      );
    }
  }

  globalThis.ReadableStream = ReadableStream;
  globalThis.ReadableStreamDefaultReader = ReadableStreamDefaultReader;
  globalThis.ReadableStreamBYOBReader = ReadableStreamBYOBReader;
  globalThis.ReadableStreamDefaultController = ReadableStreamDefaultController;
  globalThis.ReadableByteStreamController = ReadableStreamDefaultController;
  globalThis.ReadableStreamBYOBRequest = ReadableStreamBYOBRequest;
  globalThis.WritableStream = WritableStream;
  globalThis.WritableStreamDefaultWriter = WritableStreamDefaultWriter;
  globalThis.WritableStreamDefaultController = WritableStreamDefaultController;
  globalThis.TransformStream = TransformStream;
  globalThis.TransformStreamDefaultController = TransformStreamDefaultController;

  // ---------------------------------------------------------------------------
  // TextDecoderStream & TextEncoderStream
  // ---------------------------------------------------------------------------
  class TextDecoderStream extends TransformStream {
    constructor(label = 'utf-8', options = {}) {
      const decoder = new TextDecoder(label, options);
      super({
        transform(chunk, controller) {
          const text = decoder.decode(chunk, { stream: true });
          if (text) controller.enqueue(text);
        },
        flush(controller) {
          const text = decoder.decode();
          if (text) controller.enqueue(text);
        },
      });
      this.encoding = decoder.encoding;
      this.fatal = decoder.fatal;
      this.ignoreBOM = decoder.ignoreBOM;
    }
  }

  class TextEncoderStream extends TransformStream {
    constructor() {
      const encoder = new TextEncoder();
      let pendingHigh = '';
      super({
        transform(chunk, controller) {
          let str = pendingHigh + String(chunk);
          pendingHigh = '';
          if (str.length > 0) {
            const last = str.charCodeAt(str.length - 1);
            if (last >= 0xd800 && last <= 0xdbff) {
              pendingHigh = str[str.length - 1];
              str = str.slice(0, -1);
            }
          }
          if (str.length > 0) controller.enqueue(encoder.encode(str));
        },
        flush(controller) {
          if (pendingHigh) {
            controller.enqueue(encoder.encode(pendingHigh));
            pendingHigh = '';
          }
        },
      });
      this.encoding = 'utf-8';
    }
  }

  globalThis.TextDecoderStream = TextDecoderStream;
  globalThis.TextEncoderStream = TextEncoderStream;

  // ---------------------------------------------------------------------------
  // CompressionStream & DecompressionStream (backed by flate2 in Rust)
  // ---------------------------------------------------------------------------
  class CompressionStream extends TransformStream {
    constructor(format) {
      let handleId;
      try {
        handleId = __nativeCompressCreate('compress', String(format));
      } catch (e) {
        throw makeNativeError(e);
      }
      super({
        transform(chunk, controller) {
          const bytes = toUint8View(chunk);
          try {
            const out = __nativeCompressWrite(handleId, bytes);
            if (out && out.byteLength > 0) controller.enqueue(out);
          } catch (e) {
            throw makeNativeError(e);
          }
        },
        flush(controller) {
          try {
            const out = __nativeCompressFinish(handleId);
            if (out && out.byteLength > 0) controller.enqueue(out);
          } catch (e) {
            throw makeNativeError(e);
          }
        },
      });
    }
  }

  class DecompressionStream extends TransformStream {
    constructor(format) {
      let handleId;
      try {
        handleId = __nativeCompressCreate('decompress', String(format));
      } catch (e) {
        throw makeNativeError(e);
      }
      super({
        transform(chunk, controller) {
          const bytes = toUint8View(chunk);
          try {
            const out = __nativeCompressWrite(handleId, bytes);
            if (out && out.byteLength > 0) controller.enqueue(out);
          } catch (e) {
            throw makeNativeError(e);
          }
        },
        flush(controller) {
          try {
            const out = __nativeCompressFinish(handleId);
            if (out && out.byteLength > 0) controller.enqueue(out);
          } catch (e) {
            throw makeNativeError(e);
          }
        },
      });
    }
  }

  globalThis.CompressionStream = CompressionStream;
  globalThis.DecompressionStream = DecompressionStream;

  // ---------------------------------------------------------------------------
  // Blob, File, FormData
  // ---------------------------------------------------------------------------
  const _te = new TextEncoder();
  const _td = new TextDecoder();

  function concatUint8(chunks) {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  class Blob {
    constructor(blobParts = [], options = {}) {
      const chunks = [];
      if (blobParts != null) {
        for (const part of blobParts) {
          if (part instanceof Blob) {
            chunks.push(part._bytes);
          } else if (ArrayBuffer.isView(part)) {
            chunks.push(new Uint8Array(part.buffer, part.byteOffset, part.byteLength).slice());
          } else if (part instanceof ArrayBuffer) {
            chunks.push(new Uint8Array(part).slice());
          } else {
            chunks.push(_te.encode(String(part)));
          }
        }
      }
      this._bytes = concatUint8(chunks);
      const rawType = options?.type !== undefined ? String(options.type) : '';
      this.type = /^[\x20-\x7e]*$/.test(rawType) ? rawType.toLowerCase() : '';
    }
    get size() {
      return this._bytes.byteLength;
    }
    slice(start = 0, end = this.size, contentType = '') {
      const len = this.size;
      const s = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
      const e = end < 0 ? Math.max(len + end, 0) : Math.min(end, len);
      const sliced = this._bytes.slice(s, Math.max(s, e));
      return new Blob([sliced], { type: contentType });
    }
    async arrayBuffer() {
      return this._bytes.slice().buffer;
    }
    async bytes() {
      return this._bytes.slice();
    }
    async text() {
      return _td.decode(this._bytes);
    }
    stream() {
      const copy = this._bytes.slice();
      return new ReadableStream({
        start(c) {
          if (copy.byteLength > 0) c.enqueue(copy);
          c.close();
        },
      });
    }
  }

  class File extends Blob {
    constructor(fileBits, fileName, options = {}) {
      if (arguments.length < 2) throw new TypeError('File requires fileBits and fileName');
      super(fileBits, options);
      this.name = String(fileName);
      this.lastModified =
        options?.lastModified !== undefined ? Number(options.lastModified) : Date.now();
    }
  }

  class FormData {
    constructor() {
      this._entries = [];
    }
    append(name, value, filename) {
      const key = String(name);
      if (value instanceof Blob) {
        const fname =
          filename !== undefined
            ? String(filename)
            : value instanceof File
              ? value.name
              : 'blob';
        const file =
          value instanceof File && filename === undefined
            ? value
            : new File([value._bytes], fname, { type: value.type });
        this._entries.push([key, file]);
      } else {
        if (filename !== undefined) {
          throw new TypeError('filename argument is only valid for Blob values');
        }
        this._entries.push([key, String(value)]);
      }
    }
    set(name, value, filename) {
      const key = String(name);
      const wrapped =
        value instanceof Blob
          ? value instanceof File && filename === undefined
            ? value
            : new File([value._bytes], filename !== undefined ? String(filename) : value instanceof File ? value.name : 'blob', { type: value.type })
          : String(value);
      let replaced = false;
      const next = [];
      for (const entry of this._entries) {
        if (entry[0] === key) {
          if (!replaced) {
            next.push([key, wrapped]);
            replaced = true;
          }
        } else {
          next.push(entry);
        }
      }
      if (!replaced) next.push([key, wrapped]);
      this._entries = next;
    }
    delete(name) {
      const key = String(name);
      this._entries = this._entries.filter(([k]) => k !== key);
    }
    get(name) {
      const key = String(name);
      for (const [k, v] of this._entries) if (k === key) return v;
      return null;
    }
    getAll(name) {
      const key = String(name);
      return this._entries.filter(([k]) => k === key).map(([, v]) => v);
    }
    has(name) {
      const key = String(name);
      return this._entries.some(([k]) => k === key);
    }
    *entries() {
      for (const [k, v] of this._entries) yield [k, v];
    }
    *keys() {
      for (const [k] of this._entries) yield k;
    }
    *values() {
      for (const [, v] of this._entries) yield v;
    }
    forEach(cb, thisArg) {
      for (const [k, v] of this._entries) cb.call(thisArg, v, k, this);
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }

  function serializeMultipart(formData) {
    const boundary = '----MosettaFormBoundary' + crypto.randomUUID().replace(/-/g, '');
    const parts = [];
    for (const [name, value] of formData._entries) {
      const safeName = name.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
      if (value instanceof Blob) {
        const fname = (value instanceof File ? value.name : 'blob')
          .replace(/\r/g, '%0D')
          .replace(/\n/g, '%0A')
          .replace(/"/g, '%22');
        const ctype = value.type || 'application/octet-stream';
        parts.push(
          _te.encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"; filename="${fname}"\r\nContent-Type: ${ctype}\r\n\r\n`,
          ),
        );
        parts.push(value._bytes);
        parts.push(_te.encode('\r\n'));
      } else {
        parts.push(
          _te.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${safeName}"\r\n\r\n`),
        );
        parts.push(_te.encode(String(value)));
        parts.push(_te.encode('\r\n'));
      }
    }
    parts.push(_te.encode(`--${boundary}--\r\n`));
    return {
      boundary,
      contentType: `multipart/form-data; boundary=${boundary}`,
      bytes: concatUint8(parts),
    };
  }

  function indexOfBytes(haystack, needle, from = 0) {
    const end = haystack.length - needle.length;
    outer: for (let i = from; i <= end; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  function parseMultipart(bytes, boundary) {
    const fd = new FormData();
    const delim = _te.encode('--' + boundary);
    const crlf2 = new Uint8Array([13, 10, 13, 10]);
    let pos = indexOfBytes(bytes, delim, 0);
    if (pos === -1) throw new TypeError('Invalid multipart body: boundary not found');
    pos += delim.length;
    while (pos < bytes.length) {
      // Check closing "--"
      if (bytes[pos] === 45 && bytes[pos + 1] === 45) break;
      if (bytes[pos] === 13 && bytes[pos + 1] === 10) pos += 2;
      const headerEnd = indexOfBytes(bytes, crlf2, pos);
      if (headerEnd === -1) throw new TypeError('Invalid multipart part headers');
      const headerText = _td.decode(bytes.subarray(pos, headerEnd));
      const bodyStart = headerEnd + 4;
      const nextDelim = indexOfBytes(bytes, delim, bodyStart);
      if (nextDelim === -1) throw new TypeError('Invalid multipart closing boundary');
      let bodyEnd = nextDelim;
      if (bodyEnd >= 2 && bytes[bodyEnd - 2] === 13 && bytes[bodyEnd - 1] === 10) {
        bodyEnd -= 2;
      }
      const partBytes = bytes.slice(bodyStart, bodyEnd);

      let disp = '';
      let partType = '';
      for (const line of headerText.split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        const hName = line.slice(0, colon).trim().toLowerCase();
        const hVal = line.slice(colon + 1).trim();
        if (hName === 'content-disposition') disp = hVal;
        else if (hName === 'content-type') partType = hVal;
      }
      const nameMatch = disp.match(/;\s*name="([^"]*)"/i);
      const fileMatch = disp.match(/;\s*filename="([^"]*)"/i);
      if (nameMatch) {
        const fieldName = nameMatch[1];
        if (fileMatch) {
          fd.append(fieldName, new File([partBytes], fileMatch[1], { type: partType || 'application/octet-stream' }));
        } else {
          fd.append(fieldName, _td.decode(partBytes));
        }
      }
      pos = nextDelim + delim.length;
    }
    return fd;
  }

  globalThis.Blob = Blob;
  globalThis.File = File;
  globalThis.FormData = FormData;

  // ---------------------------------------------------------------------------
  // Headers
  // ---------------------------------------------------------------------------
  const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

  function validateHeaderName(name) {
    const s = String(name);
    if (!HEADER_NAME_RE.test(s)) {
      throw new TypeError(`Invalid header name: ${s}`);
    }
    return s.toLowerCase();
  }

  function normalizeHeaderValue(value) {
    const s = String(value).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 0 || c === 10 || c === 13 || c > 255) {
        throw new TypeError('Invalid header value');
      }
    }
    return s;
  }

  class Headers {
    constructor(init) {
      this._map = new Map();
      this._setCookies = [];
      this._immutable = false;
      if (init != null) {
        if (init instanceof Headers) {
          for (const [k, v] of init._map) this._map.set(k, v);
          this._setCookies = init._setCookies.slice();
        } else if (Array.isArray(init)) {
          for (const tuple of init) {
            if (!Array.isArray(tuple) || tuple.length !== 2) {
              throw new TypeError('Headers tuple must have length 2');
            }
            this.append(tuple[0], tuple[1]);
          }
        } else if (typeof init === 'object') {
          if (typeof init[Symbol.iterator] === 'function') {
            for (const item of init) {
              const arr = Array.from(item);
              if (arr.length !== 2) throw new TypeError('Headers tuple must have length 2');
              this.append(arr[0], arr[1]);
            }
          } else {
            for (const [k, v] of Object.entries(init)) {
              this.append(k, v);
            }
          }
        } else {
          throw new TypeError('Invalid Headers init');
        }
      }
    }
    _checkMutable() {
      if (this._immutable) throw new TypeError('Headers are immutable');
    }
    append(name, value) {
      this._checkMutable();
      const k = validateHeaderName(name);
      const v = normalizeHeaderValue(value);
      if (k === 'set-cookie') {
        this._setCookies.push(v);
      }
      const prev = this._map.get(k);
      this._map.set(k, prev !== undefined ? `${prev}, ${v}` : v);
    }
    set(name, value) {
      this._checkMutable();
      const k = validateHeaderName(name);
      const v = normalizeHeaderValue(value);
      if (k === 'set-cookie') {
        this._setCookies = [v];
      }
      this._map.set(k, v);
    }
    delete(name) {
      this._checkMutable();
      const k = validateHeaderName(name);
      if (k === 'set-cookie') this._setCookies = [];
      this._map.delete(k);
    }
    get(name) {
      const k = validateHeaderName(name);
      return this._map.has(k) ? this._map.get(k) : null;
    }
    has(name) {
      return this._map.has(validateHeaderName(name));
    }
    getSetCookie() {
      return this._setCookies.slice();
    }
    _toPairs() {
      const out = [];
      for (const [k, v] of this._map) {
        if (k === 'set-cookie') {
          for (const c of this._setCookies) out.push(['set-cookie', c]);
        } else {
          out.push([k, v]);
        }
      }
      return out;
    }
    *entries() {
      const keys = Array.from(this._map.keys()).sort();
      for (const k of keys) {
        if (k === 'set-cookie') {
          for (const c of this._setCookies) yield ['set-cookie', c];
        } else {
          yield [k, this._map.get(k)];
        }
      }
    }
    *keys() {
      for (const [k] of this.entries()) yield k;
    }
    *values() {
      for (const [, v] of this.entries()) yield v;
    }
    forEach(cb, thisArg) {
      for (const [k, v] of this.entries()) cb.call(thisArg, v, k, this);
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }

  globalThis.Headers = Headers;

  // ---------------------------------------------------------------------------
  // Body Mixin + Request + Response
  // ---------------------------------------------------------------------------
  function extractBody(bodyInit) {
    if (bodyInit === null || bodyInit === undefined) {
      return { bytes: null, stream: null, contentType: null };
    }
    if (bodyInit instanceof ReadableStream) {
      return { bytes: null, stream: bodyInit, contentType: null };
    }
    if (bodyInit instanceof Blob) {
      return { bytes: bodyInit._bytes.slice(), stream: null, contentType: bodyInit.type || null };
    }
    if (bodyInit instanceof FormData) {
      const mp = serializeMultipart(bodyInit);
      return { bytes: mp.bytes, stream: null, contentType: mp.contentType };
    }
    if (bodyInit instanceof URLSearchParams) {
      return {
        bytes: _te.encode(bodyInit.toString()),
        stream: null,
        contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      };
    }
    if (ArrayBuffer.isView(bodyInit)) {
      const slice = new Uint8Array(bodyInit.buffer, bodyInit.byteOffset, bodyInit.byteLength).slice();
      return { bytes: slice, stream: null, contentType: null };
    }
    if (bodyInit instanceof ArrayBuffer) {
      return { bytes: new Uint8Array(bodyInit).slice(), stream: null, contentType: null };
    }
    return {
      bytes: _te.encode(String(bodyInit)),
      stream: null,
      contentType: 'text/plain;charset=UTF-8',
    };
  }

  async function consumeBodyBytes(target) {
    if (target._bodyUsed) {
      throw new TypeError('Body has already been consumed');
    }
    if (target._bodyStream === null && target._bodyBytes === null) {
      return new Uint8Array(0);
    }
    if (target._bodyStream !== null) {
      if (target._bodyStream.locked) {
        throw new TypeError('Body stream is locked');
      }
      target._bodyUsed = true;
      const reader = target._bodyStream.getReader();
      const chunks = [];
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) {
            if (ArrayBuffer.isView(value)) {
              chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
            } else {
              throw new TypeError('ReadableStream chunk must be a Uint8Array');
            }
          } else {
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
      return concatUint8(chunks);
    }
    target._bodyUsed = true;
    return target._bodyBytes.slice();
  }

  function makeBodyStream(target) {
    if (target._bodyStream !== null) return target._bodyStream;
    if (target._bodyBytes === null) return null;
    const bytes = target._bodyBytes;
    const stream = new ReadableStream({
      start(c) {
        if (bytes.byteLength > 0) c.enqueue(bytes.slice());
        c.close();
      },
    });
    target._bodyStream = stream;
    return stream;
  }

  const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);
  const STANDARD_METHODS = new Set(['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT']);

  class Request {
    constructor(input, init = {}) {
      let urlStr;
      let method = 'GET';
      let headers = new Headers();
      let bodyInit = undefined;
      let redirect = 'follow';
      let credentials = 'same-origin';
      let parentSignal = null;

      if (input instanceof Request) {
        urlStr = input.url;
        method = input.method;
        headers = new Headers(input.headers);
        redirect = input.redirect;
        credentials = input.credentials;
        parentSignal = input.signal;
        if (init.body === undefined && (input._bodyBytes !== null || input._bodyStream !== null)) {
          if (input._bodyUsed || input._bodyStream?.locked) {
            throw new TypeError('Cannot construct Request from a disturbed or locked Request');
          }
          bodyInit = input._bodyStream ?? input._bodyBytes.slice();
          input._bodyUsed = true;
        }
      } else {
        urlStr = String(input);
      }

      let parsed;
      try {
        parsed = new URL(urlStr);
      } catch {
        throw new TypeError(`Invalid Request URL: ${urlStr}`);
      }
      if (parsed.username || parsed.password) {
        throw new TypeError('Request URL must not include credentials');
      }

      if (init.method !== undefined) {
        const rawM = String(init.method);
        const upper = rawM.toUpperCase();
        if (FORBIDDEN_METHODS.has(upper)) {
          throw new TypeError(`Forbidden HTTP method: ${rawM}`);
        }
        method = STANDARD_METHODS.has(upper) ? upper : rawM;
      }
      if (init.headers !== undefined) {
        headers = new Headers(init.headers);
      }
      if (init.redirect !== undefined) redirect = String(init.redirect);
      if (init.credentials !== undefined) credentials = String(init.credentials);
      if (init.body !== undefined && init.body !== null) {
        if (method === 'GET' || method === 'HEAD') {
          throw new TypeError('Request with GET/HEAD method cannot have body');
        }
        bodyInit = init.body;
      }

      const extracted = extractBody(bodyInit);
      if (extracted.contentType && !headers.has('content-type')) {
        headers.set('content-type', extracted.contentType);
      }

      this.url = parsed.href;
      this.method = method;
      this.headers = headers;
      this.redirect = redirect;
      this.credentials = credentials;
      this.mode = init.mode || 'cors';
      this.cache = init.cache || 'default';
      this.referrer = init.referrer || 'about:client';
      this.integrity = init.integrity || '';
      this.keepalive = Boolean(init.keepalive);
      this._bodyBytes = extracted.bytes;
      this._bodyStream = extracted.stream;
      this._bodyUsed = false;

      const sig = init.signal !== undefined ? init.signal : parentSignal;
      if (sig) {
        this.signal = AbortSignal.any([sig]);
      } else {
        this.signal = new AbortController().signal;
      }
    }
    get bodyUsed() {
      return this._bodyUsed || Boolean(this._bodyStream?.locked);
    }
    get body() {
      return makeBodyStream(this);
    }
    clone() {
      if (this._bodyUsed || this._bodyStream?.locked) {
        throw new TypeError('Cannot clone Request with used or locked body');
      }
      const copy = Object.create(Request.prototype);
      copy.url = this.url;
      copy.method = this.method;
      copy.headers = new Headers(this.headers);
      copy.redirect = this.redirect;
      copy.credentials = this.credentials;
      copy.mode = this.mode;
      copy.cache = this.cache;
      copy.referrer = this.referrer;
      copy.integrity = this.integrity;
      copy.keepalive = this.keepalive;
      copy.signal = AbortSignal.any([this.signal]);
      copy._bodyUsed = false;
      if (this._bodyStream !== null) {
        const [a, b] = this._bodyStream.tee();
        this._bodyStream = a;
        copy._bodyStream = b;
        copy._bodyBytes = null;
      } else {
        copy._bodyStream = null;
        copy._bodyBytes = this._bodyBytes ? this._bodyBytes.slice() : null;
      }
      return copy;
    }
    async arrayBuffer() {
      return (await consumeBodyBytes(this)).buffer;
    }
    async bytes() {
      return await consumeBodyBytes(this);
    }
    async text() {
      return _td.decode(await consumeBodyBytes(this));
    }
    async json() {
      return JSON.parse(await this.text());
    }
    async blob() {
      const bytes = await consumeBodyBytes(this);
      return new Blob([bytes], { type: this.headers.get('content-type') || '' });
    }
    async formData() {
      const ct = this.headers.get('content-type') || '';
      const bytes = await consumeBodyBytes(this);
      return parseFormDataBody(ct, bytes);
    }
  }

  function parseFormDataBody(ct, bytes) {
    const lower = ct.toLowerCase();
    if (lower.includes('application/x-www-form-urlencoded')) {
      const params = new URLSearchParams(_td.decode(bytes));
      const fd = new FormData();
      for (const [k, v] of params) fd.append(k, v);
      return fd;
    }
    if (lower.includes('multipart/form-data')) {
      const m = ct.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
      if (!m) throw new TypeError('Missing multipart boundary');
      return parseMultipart(bytes, m[1] || m[2]);
    }
    throw new TypeError(`Invalid Content-Type for formData(): ${ct}`);
  }

  const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
  const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

  class Response {
    constructor(body = null, init = {}) {
      const status = init?.status !== undefined ? Number(init.status) : 200;
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        throw new RangeError(`Invalid Response status: ${status}`);
      }
      const statusText = init?.statusText !== undefined ? String(init.statusText) : '';
      for (let i = 0; i < statusText.length; i++) {
        const c = statusText.charCodeAt(i);
        if (c === 10 || c === 13 || c > 255) {
          throw new TypeError('Invalid Response statusText');
        }
      }
      if (NULL_BODY_STATUSES.has(status) && body !== null && body !== undefined) {
        throw new TypeError(`Response with status ${status} cannot have a body`);
      }

      const headers = new Headers(init?.headers);
      const extracted = extractBody(body);
      if (extracted.contentType && !headers.has('content-type')) {
        headers.set('content-type', extracted.contentType);
      }

      this.status = status;
      this.statusText = statusText;
      this.ok = status >= 200 && status <= 299;
      this.headers = headers;
      this.type = 'default';
      this.url = '';
      this.redirected = false;
      this._bodyBytes = extracted.bytes;
      this._bodyStream = extracted.stream;
      this._bodyUsed = false;
    }
    get bodyUsed() {
      return this._bodyUsed || Boolean(this._bodyStream?.locked);
    }
    get body() {
      return makeBodyStream(this);
    }
    clone() {
      if (this._bodyUsed || this._bodyStream?.locked) {
        throw new TypeError('Cannot clone Response with used or locked body');
      }
      const copy = Object.create(Response.prototype);
      copy.status = this.status;
      copy.statusText = this.statusText;
      copy.ok = this.ok;
      copy.headers = new Headers(this.headers);
      copy.type = this.type;
      copy.url = this.url;
      copy.redirected = this.redirected;
      copy._bodyUsed = false;
      if (this._bodyStream !== null) {
        const [a, b] = this._bodyStream.tee();
        this._bodyStream = a;
        copy._bodyStream = b;
        copy._bodyBytes = null;
      } else {
        copy._bodyStream = null;
        copy._bodyBytes = this._bodyBytes ? this._bodyBytes.slice() : null;
      }
      return copy;
    }
    async arrayBuffer() {
      return (await consumeBodyBytes(this)).buffer;
    }
    async bytes() {
      return await consumeBodyBytes(this);
    }
    async text() {
      return _td.decode(await consumeBodyBytes(this));
    }
    async json() {
      return JSON.parse(await this.text());
    }
    async blob() {
      const bytes = await consumeBodyBytes(this);
      return new Blob([bytes], { type: this.headers.get('content-type') || '' });
    }
    async formData() {
      const ct = this.headers.get('content-type') || '';
      const bytes = await consumeBodyBytes(this);
      return parseFormDataBody(ct, bytes);
    }
    static json(data, init = {}) {
      const body = JSON.stringify(data);
      if (body === undefined) throw new TypeError('Value is not JSON serializable');
      const headers = new Headers(init?.headers);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      return new Response(body, { ...init, headers });
    }
    static redirect(url, status = 302) {
      if (!REDIRECT_STATUSES.has(Number(status))) {
        throw new RangeError(`Invalid redirect status: ${status}`);
      }
      const parsed = new URL(String(url));
      const res = new Response(null, { status: Number(status), headers: { Location: parsed.href } });
      res.headers._immutable = true;
      return res;
    }
    static error() {
      const res = Object.create(Response.prototype);
      res.type = 'error';
      res.status = 0;
      res.statusText = '';
      res.ok = false;
      res.url = '';
      res.redirected = false;
      res.headers = new Headers();
      res.headers._immutable = true;
      res._bodyBytes = null;
      res._bodyStream = null;
      res._bodyUsed = false;
      return res;
    }
  }

  globalThis.Request = Request;
  globalThis.Response = Response;
})(globalThis);
