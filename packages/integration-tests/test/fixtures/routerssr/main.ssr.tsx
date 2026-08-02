// Custom ssr grain (convention-with-override): the coder supplies the react runtime —
// this is also where preact/compat would plug in. The marker export proves THIS file was built
// instead of the generated default.
import * as react from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToReadableStream } from 'react-dom/server.edge';
import { defineSsrModule } from '@distrojs/server/ssr';

export const X_CUSTOM_SSR = 'X_CUSTOM_SSR';

export default defineSsrModule({
  react,
  jsxRuntime,
  renderToReadableStream: (element, options) => renderToReadableStream(element, options),
});
