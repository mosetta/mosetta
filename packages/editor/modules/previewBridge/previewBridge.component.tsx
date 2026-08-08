// The editor's agent inside the preview realm, as a MODULE: the render runtime attaches this node
// under the page root when the canvas asks for an editable preview (see the agent itself in
// previewAgent.ts). It renders nothing — everything visible is drawn by the editor's overlay, in
// the editor's own document.
//
// A component facet, not a page-level script, on purpose: the agent then arrives, loads and dies
// through the very protocol it serves — one code path for every module of a page.
import { defineComponentModule } from '@distrojs/react';
import { useComponent, PREVIEW_CONTRACT } from '@distrojs/react/hooks';
import { useDi } from '@distrojs/react/di';
import { HOST_CONTRACTS_TOKEN, PAGE_MANAGER_TOKEN } from '@distrojs/runtime/client';
import { useEffect } from 'react';
import { PreviewAgent, withAgentNode } from './previewAgent';
import { previewBridgeIdOf } from './previewBridgeCommon';

/**
 * What a SERVICE module shows as its preview: not its representation (it has none), but what it
 * is for — the rule for every distribution component without a face.
 */
function BridgeAbout() {
  return (
    <div style={{ padding: '4px 2px', maxWidth: '260px', color: '#71717a', fontSize: '13px', lineHeight: 1.5 }}>
      Service module: the editor’s agent inside the live page preview. It connects the page realm
      to the workbench overlay — geometry, selection, live tree updates — and draws nothing itself.
    </div>
  );
}

function BridgeLive() {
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
}

// NOT useIsPreviewMode: the canvas REALM is where this module works — the realm flag turning it
// into a description card would kill the very agent the preview runs on. Only a HOST's word
// ("you are a specimen", the bubble's contract) means there is no realm to serve.
function BridgeComponent() {
  const contracts = useDi(HOST_CONTRACTS_TOKEN);
  return contracts?.[PREVIEW_CONTRACT] === true ? <BridgeAbout /> : <BridgeLive />;
}

export default defineComponentModule({
  Component: () => <BridgeComponent />,
  defaultSettings() {
    return {};
  },
});
