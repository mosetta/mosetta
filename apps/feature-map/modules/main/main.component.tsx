import { defineRootComponentModule } from '@distrojs/react';
import { DefaultRootComponent } from '@distrojs/react/tree';

// The ROOT component module: the page tree's root references this facet, the framework
// DefaultRootComponent does DI birth + children render, mounting lives in the sibling SCRIPT facet.
export default defineRootComponentModule({ Component: DefaultRootComponent });
