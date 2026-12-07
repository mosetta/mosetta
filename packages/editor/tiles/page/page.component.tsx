/** @ui-surface none — structural page root container without own interactive controls */
import { defineRootComponentSide } from '@mosetta/react';
import { defaultReactRoot } from '@mosetta/react/start';

// The editor's ROOT component module: the framework's default root covers it fully — the panels
// get their server-action slice lazily from useServerAction, nothing editor-specific remains at
// the root. It doubles as the root the palette mounts previews with.
export default defineRootComponentSide(defaultReactRoot);
