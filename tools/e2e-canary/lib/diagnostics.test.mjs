import assert from 'node:assert/strict';
import test from 'node:test';
import { attachPageDiagnostics } from './diagnostics.mjs';

/** A page double with a hand-turned clock: every timer is fired by `advance`. */
function fakePage(label) {
  const handlers = new Map();
  const timers = new Set();
  const lines = [];
  let now = 1_000_000;
  const page = {
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
  };
  const original = { now: Date.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout, log: console.log };
  Date.now = () => now;
  globalThis.setTimeout = (handler, ms) => {
    const timer = { handler, at: now + ms, unref() {} };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => timers.delete(timer);
  console.log = (line) => lines.push(line);
  const diagnostics = attachPageDiagnostics(page, label);
  return {
    lines,
    timers,
    diagnostics,
    fire(name, arg) {
      for (const handler of handlers.get(name) ?? []) handler(arg);
    },
    advance(ms) {
      const end = now + ms;
      // A due timer runs at its own moment, as it would on a real clock.
      for (const timer of [...timers].sort((left, right) => left.at - right.at)) {
        if (timer.at > end) continue;
        timers.delete(timer);
        now = timer.at;
        timer.handler();
      }
      now = end;
    },
    restore() {
      Date.now = original.now;
      globalThis.setTimeout = original.set;
      globalThis.clearTimeout = original.clear;
      console.log = original.log;
    },
  };
}

const request = (resourceType, method, url) => ({
  resourceType: () => resourceType,
  method: () => method,
  url: () => url,
  failure: () => null,
});

test('a document request is named in the log once it has kept the page waiting for ten seconds', () => {
  const page = fakePage('ui-owner');
  try {
    const document = request('document', 'GET', 'https://platform.mosetta.dev/workbench/palettes?__mosetta_document=1&previewToken=hidden-value');
    const script = request('script', 'GET', 'https://code.mosetta.dev/editor/page.mjs');
    page.fire('request', document);
    page.fire('request', script);
    page.advance(9_999);
    assert.deepEqual(page.lines, []);
    page.advance(1);
    page.fire('requestfinished', document);
    page.fire('requestfinished', script);
  } finally {
    page.restore();
  }
  assert.deepEqual(page.lines, [
    '[ui-owner] still waiting after 10000ms: document GET https://platform.mosetta.dev/workbench/palettes?__mosetta_document&previewToken',
    '[ui-owner] took 10000ms: document GET https://platform.mosetta.dev/workbench/palettes?__mosetta_document&previewToken',
  ]);
  assert.deepEqual(page.diagnostics.slowRequests, page.lines);
  assert.equal(page.timers.size, 0, 'a finished request leaves no timer behind');
});

test('a slow request is written with its outcome when it ends, and a quick one stays silent', () => {
  const page = fakePage('owner');
  try {
    const consent = request('fetch', 'GET', 'https://auth.mosetta.dev/authorize?request=hidden-value');
    const quick = request('fetch', 'POST', 'https://platform.mosetta.dev/api/server-action/@mosetta/platform@0.0.78/projects/server/myAccount');
    page.fire('request', quick);
    page.advance(4_000);
    page.fire('requestfinished', quick);
    page.fire('request', consent);
    page.advance(30_000);
    consent.failure = () => ({ errorText: 'net::ERR_TIMED_OUT' });
    page.fire('requestfailed', consent);
  } finally {
    page.restore();
  }
  assert.deepEqual(page.lines, [
    '[owner] still waiting after 10000ms: fetch GET https://auth.mosetta.dev/authorize?request',
    '[owner] took 30000ms: fetch GET https://auth.mosetta.dev/authorize?request (net::ERR_TIMED_OUT)',
  ]);
  assert.equal(page.timers.size, 0);
});

test('closing the page drops the timers of the requests that never ended', () => {
  const page = fakePage('owner');
  try {
    page.fire('request', request('xhr', 'POST', 'https://platform.mosetta.dev/api/server-action/extension-point'));
    page.fire('close');
    page.advance(60_000);
  } finally {
    page.restore();
  }
  assert.deepEqual(page.lines, []);
  assert.equal(page.timers.size, 0);
});
