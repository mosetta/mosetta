import { defineRootComponentModule } from '@distrojs/react';
import { defaultReactRoot } from '@distrojs/react/start';

// The ROOT component module: the page tree's root references this facet, the framework
// DefaultRootComponent does DI birth + children render, mounting lives in the sibling SCRIPT facet.
export default defineRootComponentModule(defaultReactRoot);
