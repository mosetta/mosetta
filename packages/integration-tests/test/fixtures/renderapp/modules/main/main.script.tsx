import { startAndMount } from '@distrojs/react/start';
// The root module's script facet: the browser entry of the page. The default is
// this one-liner — start() + unconditional hydrate of this module's Component; preact/custom
// mounting would write its own body against `start()` instead.

void startAndMount();
