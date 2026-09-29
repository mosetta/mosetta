import { defineRootComponentModule } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';

// The ROOT component module: the page tree's root references this facet, the framework
// DefaultRootComponent does DI birth + children render, mounting lives in the sibling SCRIPT facet.
export default defineRootComponentModule(defaultReactRoot);
