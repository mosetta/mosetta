// The editor's agent inside the preview realm, as a MODULE: the render runtime attaches this node
// under the page root when the canvas asks for an editable preview (see the agent itself in
// previewAgent.ts). It renders nothing — everything visible is drawn by the editor's overlay, in
// the editor's own document.
//
// A component facet, not a page-level script, on purpose: the agent then arrives, loads and dies
// through the very protocol it serves — one code path for every module of a page.
import { defineComponentModule } from '@distrojs/react';
import { useEffect } from 'react';
import { PreviewAgent } from './previewAgent';

export default defineComponentModule({
  Component: () => {
    useEffect(() => {
      const agent = new PreviewAgent();
      agent.start();
      return () => agent.stop();
    }, []);
    return null;
  },
  defaultSettings() {
    return {};
  },
});
