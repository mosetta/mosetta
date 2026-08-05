// The editor's agent inside the preview realm, as a MODULE: the render runtime attaches this node
// under the page root when the canvas asks for an editable preview (see the agent itself in
// previewAgent.ts). It renders nothing — everything visible is drawn by the editor's overlay, in
// the editor's own document.
//
// A component facet, not a page-level script, on purpose: the agent then arrives, loads and dies
// through the very protocol it serves — one code path for every module of a page.
import { defineComponentModule } from '@distrojs/react';
import { useComponent } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { PAGE_MANAGER_TOKEN } from '@distrojs/runtime/client';
import { useEffect } from 'react';
import { PreviewAgent, withAgentNode } from './previewAgent';
import { previewBridgeIdOf } from './previewBridgeCommon';

export default defineComponentModule({
  Component: () => {
    // the page MANAGER is how a new tree reaches a mounted application: the editor sends the tree
    // it holds, this puts it where the root component reads from, and react does the rest
    const pageManager = useDi(PAGE_MANAGER_TOKEN);
    // this module's own full name — the node to carry over every incoming tree
    const self = previewBridgeIdOf(useComponent().reference);

    useEffect(() => {
      const agent = new PreviewAgent({
        applyPage: (page) => pageManager.setCurrentPage(
          withAgentNode(pageManager.getCurrentPage(), page, self),
        ),
      });
      agent.start();
      return () => agent.stop();
    }, [pageManager, self]);
    return null;
  },
  defaultSettings() {
    return {};
  },
});
