import { defineRootComponentModule } from '@distrojs/react';
import { DefaultRootComponent } from '@distrojs/react/tree';

// The ROOT component module: the page tree's root references this facet; the
// framework DefaultRootComponent does DI birth + children render, mounting lives in the sibling
// SCRIPT facet. Custom chrome would replace the Component with its own.
export default defineRootComponentModule({ Component: DefaultRootComponent });
