import { defineRootComponentModule } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';

// a page root: its generated ssr facet is the server monolith the serverEsbuild hook tags
export default defineRootComponentModule(defaultReactRoot);
