import { defineRootComponentModule } from '@distrojs/react';
import { defaultReactRoot } from '@distrojs/react/start';

// The editor's ROOT component module: the framework's default root covers it fully — the panels
// get their server-action slice lazily from useServerAction, nothing editor-specific remains at
// the root. It doubles as the root the palette mounts previews with (ADR-0034 §5).
export default defineRootComponentModule(defaultReactRoot);
