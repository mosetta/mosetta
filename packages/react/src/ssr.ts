// @distrojs/react/ssr — the SSR facet a REACT app writes: `export default defineSsrModule()`.
//
// The definer lives with its binding, not with the server: which renderer turns a tree into a
// stream is the binding's business, and the server's business is everything around it (closure
// linking, the shell, the head channel, preview tokens) — that engine is `createSsrModule`, and
// this file only hands it the react family.
//
// A page on another binding writes its own definer over the same engine; that is the whole reason
// the runtime was ever a parameter. Nothing here is imported by browser code: an ssr facet is
// built into the isolate grain, which is why react-dom/server may be named at all.
import * as react from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as reactDom from 'react-dom/server.edge';
import { renderToReadableStream } from 'react-dom/server.edge';
import { createSsrModule } from '@distrojs/server/ssr';
import type { ISsrModule } from '@distrojs/server/ssr';

export function defineSsrModule(): ISsrModule {
  return createSsrModule({
    react: react,
    jsxRuntime,
    reactDom,
    renderToReadableStream: (element, options) => renderToReadableStream(element as never, options),
  });
}
