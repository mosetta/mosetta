// @mosetta/react/ssr — the REACT half of a server render: `export default defineSsrSide()`.
//
// Everything dialect-specific lives here, and nothing else does. The engine (@mosetta/server/ssr)
// knows which artifacts enter the isolate and how they link, how the head channel counts, what a
// preview token means and what a shell must carry; it hands all of that over as DATA. This file
// knows how to make an element, how to hold the head open until the body settles, and how to turn
// the result into a stream — which is react's business and no one else's.
//
// NO JSX on purpose: the shell is built with createElement so this file reads the same way the
// engine's contract does — a tree of data, not markup.
import { createElement, Suspense, type FC, type ReactElement } from 'react';
import * as react from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom/server.edge';
import { renderToReadableStream } from 'react-dom/server.edge';
import { createRootRenderer } from '@mosetta/server/ssr';
import { parseBlueprintRef } from '@mosetta/runtime/naming';
import * as di from '@mosetta/di';
import * as runtimeClient from '@mosetta/runtime/client';
import type { IShellRequest, IRootRenderer } from '@mosetta/server/ssr';
import { isRightToLeft } from '@mosetta/core/internal';

interface IShellEnvelopeMeta {
  readonly title: string;
  readonly description: string | null;
  readonly htmlProps: Record<string, string> | null;
}

const raw = (html: string): { dangerouslySetInnerHTML: { __html: string } } => ({
  dangerouslySetInnerHTML: { __html: html },
});

function bootUrlOf(base: string, path: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `${base}${path}`;
}

function readEnvelopeMeta(envelope: IShellRequest['envelope']): IShellEnvelopeMeta {
  const meta = (envelope as { meta?: { title?: unknown; description?: unknown } }).meta;
  const title = typeof meta?.title === 'string' && meta.title ? meta.title : 'mosetta';
  const description = typeof meta?.description === 'string' && meta.description ? meta.description : null;
  const lang = (envelope as { route?: { lang?: unknown } }).route?.lang;
  const htmlProps = typeof lang === 'string' && lang
    ? { lang, ...(isRightToLeft(lang) ? { dir: 'rtl' } : {}) }
    : null;
  return { title, description, htmlProps };
}

function buildBootLinkElements(request: IShellRequest): ReactElement[] {
  const base = request.envelope.hostBase;
  // Warm the declared browser closure during parsing (factory loader loads via classic script tags)
  const preloads = request.boot.preloadPaths.map((link) => createElement('link', {
    key: `preload:${link.path}`,
    rel: 'preload',
    as: 'script',
    href: bootUrlOf(base, link.path),
    ...(link.integrity ? { integrity: link.integrity, crossOrigin: 'anonymous' } : {}),
  }));
  const styles = request.boot.stylePaths.map((link) => createElement('link', {
    key: `style:${link.path}`,
    rel: 'stylesheet',
    href: bootUrlOf(base, link.path),
    crossOrigin: 'anonymous',
    ...(link.integrity ? { integrity: link.integrity } : {}),
  }));
  return [...preloads, ...styles];
}

function headTagsElement(request: IShellRequest): ReactElement {
  let settled = false;
  const waiting = request.waitHead().then(() => {
    settled = true;
  });

  function HeadTags(): ReactElement[] {
    // eslint-disable-next-line @typescript-eslint/only-throw-error -- Suspense protocol
    if (!settled) throw waiting;
    return request.headTags().map(([key, entry]) => createElement(entry.tag, {
      key,
      'data-mosetta-head-key': key,
      ...entry.attributes,
      ...(entry.html !== undefined ? raw(entry.html) : {}),
    }));
  }

  return createElement(Suspense, { fallback: null }, createElement(HeadTags, null));
}

function shellElement(request: IShellRequest): ReactElement {
  const { envelope, preview } = request;
  const { title, description, htmlProps } = readEnvelopeMeta(envelope);
  const Root = request.app?.Component as FC<{
    moduleTreeNode: unknown;
    ssrChannel: unknown;
    preview?: { type: string };
  }> | undefined;
  const appElement = Root
    ? createElement(Root, {
      moduleTreeNode: envelope,
      ssrChannel: request.channel,
      ...(preview ? { preview: { type: runtimeClient.FULL_APP_PREVIEW } } : {}),
    })
    : null;

  return createElement(
    'html',
    htmlProps,
    createElement(
      'head',
      null,
      createElement('meta', { charSet: 'utf-8' }),
      createElement('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      createElement('title', null, title),
      ...(description ? [createElement('meta', { name: 'description', content: description })] : []),
      createElement('style', raw('html,body,#root{margin:0;padding:0}')),
      ...buildBootLinkElements(request),
      headTagsElement(request),
      preview ? createElement('script', raw('window.__mosettaPreview=true')) : null,
    ),
    createElement('body', null, createElement('div', { id: 'root' }, appElement)),
  );
}

export function defineSsrSide(): IRootRenderer {
  return createRootRenderer({
    substitutions: {
      // A published palette can select an older client that reads only the browser global.
      // Keep the DI container and its SSR channel on the same runtime as the renderer.
      // Its global scope is identity-based, so tile hooks must see the same DI instance.
      '@mosetta/runtime/client': runtimeClient,
      '@mosetta/di': di,
      react: react,
      'react/jsx-runtime': jsxRuntime,
      'react-dom': reactDom,
      'react-dom/client': reactDom,
    },
    async renderShell(request: IShellRequest): Promise<ReadableStream> {
      const stream = await renderToReadableStream(shellElement(request), {
        signal: request.signal,
        onError(error, info) {
          // BlueprintNodeRenderer sets the tile reference as the component display name.
          const tile = info?.componentStack?.split('\n')
            .map((line) => line.trim().split(/\s+/)[1])
            .find((name) => name && parseBlueprintRef(name));
          request.onError(error, tile);
        },
      });
      await stream.allReady;
      return stream;
    },
  });
}
