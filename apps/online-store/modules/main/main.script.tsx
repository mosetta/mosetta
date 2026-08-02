import { startAndMount } from '@distrojs/react/start';
// The root module's script facet: the browser entry of the page — start() +
// unconditional hydrate of this module's Component. Custom boot order / preact would replace
// this one-liner with its own body against `start()`.

void startAndMount();
