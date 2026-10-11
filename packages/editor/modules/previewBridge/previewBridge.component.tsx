// The editor's agent inside the preview realm, as a MODULE: the render runtime attaches this node
// under the page root when the canvas asks for an editable preview (see the agent itself in
// previewAgent.ts). It renders nothing — everything visible is drawn by the editor's overlay, in
// the editor's own document.
//
// A component facet, not a page-level script, on purpose: the agent then arrives, loads and dies
// through the very protocol it serves — one code path for every module of a page.
import { defineComponentModule, markInternalModule } from '@mosetta/react';
import { useComponent, usePreviewType, PALETTE_PREVIEW, useSettings } from '@mosetta/react';
import { useDi } from '@mosetta/react';
import { PAGE_MANAGER_TOKEN, REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import { useEffect, useRef } from 'react';
import { PreviewAgent, withAgentNode } from './previewAgent';
import { withLanding } from './landing';
import { previewBridgeIdOf } from './previewBridgeCommon';
import type { ILandingPlace } from './previewBridgeCommon';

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
  // the editor's views of reference providers land in the store every application is born with
  const views = useDi(REF_VIEWS_TOKEN);
  // this module's own full name — the node to carry over every incoming tree
  const self = previewBridgeIdOf(useComponent().reference);
  // where a block is about to go: every tree that arrives meanwhile gets the landing space too
  const landing = useRef<ILandingPlace | null>(null);

  useEffect(() => {
    const agent = new PreviewAgent({
      applyPage: (page) => pageManager.setCurrentPage(
        withLanding(withAgentNode(pageManager.getCurrentPage(), page, self), landing.current, self),
      ),
      applyLanding: (at) => {
        landing.current = at;
        pageManager.setCurrentPage(withLanding(pageManager.getCurrentPage(), at, self));
      },
      applyViews: (next) => views.set(next),
    });
    agent.start();
    return () => agent.stop();
  }, [pageManager, views, self]);
  return null;
}

/**
 * The LANDING SPACE: a little emptiness where a block is about to go, so the editor can frame the
 * very spot (the overlay draws on it, this draws nothing). It does not know the layout around it,
 * and does not need to: a block in flow takes the whole width, a flex row gives it its least width
 * and stretches it to the row's height, a column or a grid stretches it across.
 */
function LandingSpace() {
  return (
    <div data-mosetta-landing
         aria-hidden="true"
         style={{
           display: 'block',
           boxSizing: 'border-box',
           minWidth: '96px',
           minHeight: '48px',
           flex: '0 0 auto',
           alignSelf: 'stretch',
           justifySelf: 'stretch',
           pointerEvents: 'none',
         }} />
  );
}

// By the preview's TYPE, never the flag: a FULL-APP preview (the canvas realm) is exactly where
// this module WORKS — branching on useIsPreviewMode() would turn the agent into a description
// card at its own workplace. Only a palette specimen means there is no realm to serve.
function BridgeComponent() {
  const { landing } = useSettings<{ landing?: boolean }>();
  const type = usePreviewType();
  if (landing) return <LandingSpace />;
  return type === PALETTE_PREVIEW ? <BridgeAbout /> : <BridgeLive />;
}

export default markInternalModule(defineComponentModule({
  Component: BridgeComponent,
  defaultSettings() {
    return {};
  },
}));
