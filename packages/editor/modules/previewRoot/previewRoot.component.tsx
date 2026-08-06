// The root the editor mounts a PREVIEW with — an ordinary root module that also declares how to
// mount itself (ADR-0034). It exists as its own module rather than reusing the workbench's root
// for one reason: `mount` brings react-dom into the closure, the ssr isolate loads a page's root
// module to render it, and nothing that is rendered on the server should carry a browser mounter.
// This one is never a page's root — it is only ever hosted.
import { defineRootComponentModule } from '@distrojs/react';
import { defaultReactRoot } from '@distrojs/react/start';

export default defineRootComponentModule(defaultReactRoot);
