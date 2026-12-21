import assert from 'node:assert/strict';
import fs from 'node:fs';

/** The real local developer bootstrap, scoped to one dev origin; no fixture identity headers. */
export async function devEditorSession(dev, fetcher = globalThis.fetch.bind(globalThis)) {
  const origin = new URL(dev.origin).origin;
  const login = new URL(dev.browserLink ?? fs.readFileSync(dev.browserLinkPath, 'utf8').trim());
  assert.equal(login.origin, origin, 'the private developer login belongs to this dev host');
  assert.equal(login.pathname, '/__mosetta__/dev/session');
  const opened = await fetcher(login, { redirect: 'manual' });
  assert.equal(opened.status, 303, 'the server issues the local WRITE session');
  const header = opened.headers.get('set-cookie') ?? '';
  assert.ok(/;\s*HttpOnly(?:;|$)/i.test(header), 'the developer session is server-owned');
  const cookie = header.split(';')[0];
  assert.ok(/^[^=;\s]+=[^;\s]+$/.test(cookie), 'a developer session cookie was returned');
  await opened.body?.cancel();
  return {
    origin,
    fetch(input, init) {
      const request = input instanceof Request ? new Request(input, init) : new Request(new URL(input, origin), init);
      if (new URL(request.url).origin !== origin) return fetcher(request);
      const headers = new Headers(request.headers);
      if (!headers.has('authorization') && !headers.has('cookie')) headers.set('cookie', cookie);
      if (['GET', 'HEAD'].includes(request.method)) headers.set('sec-fetch-site', 'same-origin');
      else if (!headers.has('origin')) headers.set('origin', origin);
      return fetcher(new Request(request, { headers }));
    },
  };
}
