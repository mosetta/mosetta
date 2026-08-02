import { defineRootComponentModule } from '@distrojs/react';
import { DefaultRootComponent } from '@distrojs/react/tree';

// The editor's ROOT component module: the framework DefaultRootComponent covers
// it fully — the editor's panels get their server-action slice lazily from useServerAction,
// nothing editor-specific remains at the root.
export default defineRootComponentModule({ Component: DefaultRootComponent });
