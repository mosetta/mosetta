// @distrojs/react/ssr — the REACT half of a server render: `export default defineSsrModule()`.
//
// Everything dialect-specific lives here, and nothing else does. The engine (@distrojs/server/ssr)
// knows which artifacts enter the isolate and how they link, how the head channel counts, what a
// preview token means and what a shell must carry; it hands all of that over as DATA. This file
// knows how to make an element, how to hold the head open until the body settles, and how to turn
// the result into a stream — which is react's business and no one else's.
//
// A page on another binding writes the same two members over the same engine. Nothing here is ever
// imported by browser code: an ssr facet is built into the isolate grain, which is the only reason
// react-dom/server may be named at all.
//
// NO JSX on purpose: the shell is built with createElement so this file reads the same way the
// engine's contract does — a tree of data, not markup.
import { createElement, Suspense, type FC } from 'react';
import * as react from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom/server.edge';
import { renderToReadableStream } from 'react-dom/server.edge';
import { createSsrModule } from '@distrojs/server/ssr';
import { FULL_APP_PREVIEW } from '@distrojs/runtime/client';
import type { IShellRequest, ISsrModule } from '@distrojs/server/ssr';

// embed JSON safely inside <script> (prevent </script> / <!-- breakout)
const safeJson = (v: unknown): string => JSON.stringify(v).replace(/</g, '\\u003c');

const raw = (html: string) => ({ dangerouslySetInnerHTML: { __html: html } });

/**
 * The tags the head channel collected, held behind a boundary until the body settles: an action
 * started deep in the tree may still add a title. Suspense-throw is the protocol both react and
 * preact/compat understand — which is why the wait is expressed this way and not with an await.
 */
function headTagsElement(request: IShellRequest) {
  let settled = false;
  const waiting = request.waitHead().then(() => {
    settled = true;
  });
  const HeadTags = () => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
    if (!settled) throw waiting;
    // the key attribute lets the browser twin (DomHeadWriter) UPSERT over these tags
    return request.headTags().map(([key, entry]) => createElement(entry.tag, {
      key,
      'data-distro-head-key': key,
      ...entry.attributes,
      ...(entry.html !== undefined ? raw(entry.html) : {}),
    }));
  };
  return createElement(Suspense, { fallback: null }, createElement(HeadTags, null));
}

/**
 * #pageContent, serialized LAST: behind the same settle signal as the head tags, so every node
 * that declared what of its settings ships (useShippedSettings) has rendered by then. It stays
 * where the boot order wants it — before the loader, which reads it synchronously.
 */
function envelopeElement(request: IShellRequest) {
  let settled = false;
  const waiting = request.waitHead().then(() => {
    settled = true;
  });
  const PageContent = () => {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
    if (!settled) throw waiting;
    return createElement('script', { id: 'pageContent', type: 'application/json', ...raw(safeJson(request.shippedEnvelope())) });
  };
  return createElement(Suspense, { fallback: null }, createElement(PageContent, null));
}

/** the `<html>` shell: boot data in, an element tree out */
function shellElement(request: IShellRequest) {
  const { envelope, boot, preview } = request;
  const base = envelope.hostBase;
  // the page's own words in the head (react escapes them): the title a tab and a search result
  // show, the description a result shows under it; the rest of the head is the SEO feature's
  const meta = (envelope as { meta?: { title?: unknown; description?: unknown } }).meta;
  const title = typeof meta?.title === 'string' && meta.title ? meta.title : 'distrojs';
  const description = typeof meta?.description === 'string' && meta.description ? meta.description : null;
  const { scriptEntries } = boot;
  // boot order matters: #pageContent BEFORE the loader (the resolver prolog reads it
  // synchronously), entries after the loader (processed on DOMContentLoaded). Boot artifacts live
  // in version-qualified module folders — immutable URLs, no ?v=. No script facet on the root →
  // no boot scripts at all (the page data is still embedded).
  const bootTags = [
    envelopeElement(request),
    ...(scriptEntries
      ? [
        createElement('script', { src: `${base}modules/${scriptEntries.loaderId}/system.js` }),
        ...scriptEntries.entryIds.map((id) => createElement('script', { type: 'systemjs-module', src: `${base}modules/${id}/${id}.js` })),
      ]
      : []),
  ];
  // the root gets the envelope as its tree and the channel in its props — head writes and action
  // counting from anywhere below reach the engine's per-request channel that way
  // a PREVIEW is a preview on the server too: the realm mark below reaches only the browser's
  // container, so the root's prop says it here — blocks that branch on previewness (a hint for
  // an empty list, a placeholder for an analytics script) render the same html the client
  // hydrates against
  const Root = request.app?.Component as FC<{ moduleTreeNode: unknown; ssrChannel: unknown; preview?: { type: string } }> | undefined;
  const appElement = Root
    ? createElement(Root, { moduleTreeNode: envelope, ssrChannel: request.channel, ...(preview ? { preview: { type: FULL_APP_PREVIEW } } : {}) })
    : null;
  const lang = (envelope as { route?: { lang?: unknown } }).route?.lang;
  return createElement(
    'html',
    typeof lang === 'string' && lang ? { lang } : null,
    createElement(
      'head',
      null,
      createElement('meta', { charSet: 'utf-8' }),
      createElement('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      createElement('title', null, title),
      ...(description ? [createElement('meta', { name: 'description', content: description })] : []),
      createElement('style', raw('html,body,#root{margin:0;padding:0}')),
      // the declared browser closure: warm the whole artifact wave during parsing (systemjs loads
      // via script injection → classic-script destination, `as="script"`)…
      // SRI: cross-origin integrity requires CORS → crossorigin=anonymous
      ...boot.preloadPaths.map((l) => createElement('link', { rel: 'preload', as: 'script', href: `${base}${l.path}`, ...(l.integrity ? { integrity: l.integrity, crossOrigin: 'anonymous' } : {}) })),
      // …and the css of EVERY styled non-lazy tree module — client-rendered parts included
      ...boot.stylePaths.map((l) => createElement('link', { rel: 'stylesheet', href: `${base}${l.path}`, ...(l.integrity ? { integrity: l.integrity, crossOrigin: 'anonymous' } : {}) })),
      headTagsElement(request),
      // the flag must exist BEFORE any boot script runs — ModuleTreeRoot reads it to wrap the tree
      // in ProvidePreview (the whole iframe realm is a preview)
      preview ? createElement('script', raw('window.__distrojsPreview=true')) : null,
      ...bootTags,
    ),
    createElement('body', null, createElement('div', { id: 'root' }, appElement)),
  );
}

export function defineSsrModule(): ISsrModule {
  return createSsrModule({
    // what client artifacts link against instead of their own react family: every composed
    // version collapses onto these. react-dom/client is named because client artifacts import
    // hydrateRoot at the top level and only CALL it when mounting — never on the server.
    substitutions: {
      react: react,
      'react/jsx-runtime': jsxRuntime,
      'react-dom': reactDom,
      'react-dom/client': reactDom,
    },
    async renderShell(request: IShellRequest): Promise<ReadableStream> {
      const stream = await renderToReadableStream(shellElement(request), { signal: request.signal });
      // buffered mode: await allReady before a byte is read — a late-resolving head boundary
      // would otherwise ship as a fallback plus a patch script
      await stream.allReady;
      return stream;
    },
  });
}
