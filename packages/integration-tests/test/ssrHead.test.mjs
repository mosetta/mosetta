// HeadChannel pins: a Suspense boundary inside <head> waits for the
// pending-actions counter's STABILIZED zero, on BOTH renderers (react buffered via allReady,
// preact via renderToStringAsync). Scenarios: cascade+parallel actions, a page with no actions,
// and the timeout order force-resolve→abort. HeadTagsProbe mirrors the real HeadTags of
// defineSsrModule (the built-artifact integration is pinned by ssrRender).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));

// fake server actions with the stage-3 hook contract: begin on first render (throw the waiter),
// complete + addToHead in the RETRY render, idempotently
function createUseAction(channel) {
  const cache = new Map();
  return (key, delayMs, hang = false) => {
    let e = cache.get(key);
    if (!e) {
      e = { done: false, counted: false };
      channel.beginAction();
      e.promise = hang
        ? new Promise(() => {})
        : new Promise((r) => setTimeout(r, delayMs)).then(() => { e.done = true; e.value = `value-of-${key}`; });
      cache.set(key, e);
    }
    if (!e.done) throw e.promise;
    if (!e.counted) {
      e.counted = true;
      channel.addToHead(`meta-${key}`, 'meta', { name: `meta-${key}`, content: e.value });
      channel.completeAction();
    }
    return e.value;
  };
}

function buildTree({ h, Suspense, channel, useAction, kinds }) {
  const HeadTagsProbe = () => { // mirrors the real HeadTags in @distrojs/server/ssr
    if (!channel.settled) throw channel.waitSettled();
    return channel.entries().map(([key, e]) => h(e.tag, {
      key,
      ...e.attributes,
      ...(e.html !== undefined ? { dangerouslySetInnerHTML: { __html: e.html } } : {}),
    }));
  };
  const Action = ({ k, delay, hang }) => h('div', null, useAction(k, delay, hang));
  const Cascade = () => {
    // action 'b' is DISCOVERED only after 'a' resolves — its begin() runs synchronously in the
    // retry render that also completes 'a', cancelling the armed zero-check
    const v = useAction('a', 15);
    return h('div', null, v, h(Suspense, { fallback: 'loading-b' }, h(Action, { k: 'b', delay: 15 })));
  };
  const kids = [];
  if (kinds.includes('cascade')) kids.push(h(Suspense, { key: 'a', fallback: 'loading-a' }, h(Cascade, null)));
  if (kinds.includes('parallel')) kids.push(h(Suspense, { key: 'c', fallback: 'loading-c' }, h(Action, { k: 'c', delay: 5 })));
  if (kinds.includes('hang')) kids.push(h(Suspense, { key: 'z', fallback: 'loading-hang' }, h(Action, { k: 'hang', hang: true })));
  return h('html', null,
    h('head', null, h('title', null, 'x'), h(Suspense, { fallback: null }, h(HeadTagsProbe, null))),
    h('body', null, h('div', { id: 'root' }, ...kids)));
}

const headOf = (html) => html.slice(0, html.indexOf('</head>'));

describe('ssr HeadChannel stabilized-zero counter', () => {
  let HeadChannel = null;

  beforeAll(async () => {
    const src = await esbuild.build({
      entryPoints: [path.resolve(here, '..', '..', 'server', 'src', 'ssr', 'headChannel.ts')],
      bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', write: false,
    });
    ({ HeadChannel } = await import(`data:text/javascript;base64,${Buffer.from(src.outputFiles[0].text).toString('base64')}`));
  }, 120_000);

  it('react: cascade + parallel action tags land inline in <head>, clean render', async () => {
    const { createElement: h, Suspense } = await import('react');
    const { renderToReadableStream } = await import('react-dom/server.edge');
    const channel = new HeadChannel(5000);
    const useAction = createUseAction(channel);
    const errors = [];
    const orig = console.error;
    console.error = (...a) => errors.push(a.map(String).join(' '));
    const stream = await renderToReadableStream(
      buildTree({ h, Suspense, channel, useAction, kinds: ['cascade', 'parallel'] }));
    await stream.allReady; // buffered mode — nothing read before the tree fully resolved
    const html = await new Response(stream).text();
    console.error = orig;
    const head = headOf(html);
    for (const k of ['a', 'b', 'c']) {
      expect(head.includes(`meta-${k}`) && head.includes(`value-of-${k}`), `react: meta-${k} inline in head`).toBe(true);
    }
    expect(html.includes('loading-'), 'react: no leftover fallbacks (buffered render inlines everything)').toBe(false);
    expect(/\$R[CX]|<template|div hidden/.test(html), 'react: no client-patch machinery').toBe(false);
    expect(errors.length, `react: zero console.error, got: ${errors.join(' | ')}`).toBe(0);
  });

  it('react: a page with no actions settles promptly on the stable zero', async () => {
    const { createElement: h, Suspense } = await import('react');
    const { renderToReadableStream } = await import('react-dom/server.edge');
    const channel = new HeadChannel(5000);
    const useAction = createUseAction(channel);
    const started = Date.now();
    const stream = await renderToReadableStream(buildTree({ h, Suspense, channel, useAction, kinds: [] }));
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(Date.now() - started < 1000, 'no-actions page settles on the stable zero, not the guard').toBe(true);
    expect(channel.settled && !channel.forced, 'settled naturally').toBeTruthy();
    expect(html.includes('<div id="root">'), 'page rendered').toBe(true);
  });

  it('react: timeout order — force-resolve ships the partial head, abort inlines fallbacks', async () => {
    const { createElement: h, Suspense } = await import('react');
    const { renderToReadableStream } = await import('react-dom/server.edge');
    const channel = new HeadChannel(60); // short guard
    const useAction = createUseAction(channel);
    const errors = [];
    const orig = console.error;
    console.error = (...a) => errors.push(a.map(String).join(' '));
    const abort = new AbortController();
    void channel.waitSettled().then(() => { // replicates the defineSsrModule orchestration
      if (channel.forced) setTimeout(() => abort.abort(new Error('distrojs ssr render timeout')), 20);
    });
    const stream = await renderToReadableStream(
      buildTree({ h, Suspense, channel, useAction, kinds: ['parallel', 'hang'] }),
      { signal: abort.signal, onError: () => {} });
    await stream.allReady;
    const html = await new Response(stream).text();
    console.error = orig;
    expect(channel.forced, 'the guard force-resolved the counter').toBeTruthy();
    expect(headOf(html).includes('meta-c'), 'head shipped with the tags collected BEFORE the timeout').toBe(true);
    expect(html.includes('loading-hang'), 'the hung boundary shipped its fallback inline').toBe(true);
    expect(html.includes('value-of-c'), 'resolved content still inline').toBe(true);
  });

  it('preact: the same channel through preact/compat Suspense + renderToStringAsync', async () => {
    const preact = await import('preact');
    const compat = await import('preact/compat');
    const { renderToStringAsync } = await import('preact-render-to-string');
    const channel = new HeadChannel(5000);
    const useAction = createUseAction(channel);
    const html = await renderToStringAsync(
      buildTree({ h: preact.h, Suspense: compat.Suspense, channel, useAction, kinds: ['cascade', 'parallel'] }));
    const head = headOf(html);
    for (const k of ['a', 'b', 'c']) {
      expect(head.includes(`meta-${k}`) && head.includes(`value-of-${k}`), `preact: meta-${k} inline in head`).toBe(true);
    }
    expect(html.includes('loading-'), 'preact: no leftover fallbacks').toBe(false);
  });
});
