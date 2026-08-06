import { defineRootComponentModule } from '@distrojs/react';
import { defaultReactRoot } from '@distrojs/react/start';

// The ROOT component module: the page tree's root references this facet; the
// framework DefaultRootComponent does DI birth + children render, and the pair carries the
// mounting with it — the script facet only calls it, and a host (the editor's palette) can call
// the same member to put a tree of its own somewhere else. Custom chrome: reactRoot(MyChrome).
export default defineRootComponentModule(defaultReactRoot);
