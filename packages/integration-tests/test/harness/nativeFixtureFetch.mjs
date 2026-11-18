// Native authority fixtures exercise worker state and RPC warmth with independent Node HTTP sockets.
// Preserve fetch input/options, make one attempt, and leave an unknown command outcome rejected.
export function nativeFixtureFetch(input, init) {
  const headers = new Headers(init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined);
  headers.set('connection', 'close');
  return fetch(input, { ...init, headers });
}
