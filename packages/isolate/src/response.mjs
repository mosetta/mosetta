export function timed(p, signal) {
  signal.throwIfAborted();
  return new Promise((ok, fail) => {
    const abort = () => fail(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(p)
      .then(ok, fail)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}
export function stream(body, signal, finish, closeOnAbort = false) {
  const reader = body.getReader();
  let end;
  const abort = () => {
    if (closeOnAbort && signal.reason?.name === 'AbortError') end.close();
    else end.error(signal.reason);
    reader.cancel(signal.reason).catch(() => {});
    finish();
  };
  return new ReadableStream(
    {
      start(c) {
        end = c;
        signal.addEventListener('abort', abort, { once: true });
      },
      async pull(c) {
        try {
          const { done, value } = await reader.read();
          if (signal.aborted) return;
          if (!done) return c.enqueue(value);
          signal.removeEventListener('abort', abort);
          c.close();
          finish();
        } catch (e) {
          signal.removeEventListener('abort', abort);
          c.error(e);
          finish(true);
        }
      },
      cancel(reason) {
        signal.removeEventListener('abort', abort);
        finish(true);
        return reader.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 }
  );
}
