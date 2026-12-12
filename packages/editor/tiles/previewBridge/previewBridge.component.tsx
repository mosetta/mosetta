/** @ui-surface none — invisible postMessage bridge between canvas and preview iframe */
// The editor's agent inside the preview realm, as a MODULE: the render runtime attaches this node
// under the page root when the canvas asks for an editable preview (see the agent itself in
// previewAgent.ts). It renders nothing — everything visible is drawn by the editor's overlay, in
// the editor's own document.
//
// A component facet, not a page-level script, on purpose: the agent then arrives, loads and dies
// through the very protocol it serves — one code path for every module of a page.
import { defineComponentSide } from '@mosetta/react';
import { markInternalTile } from '@mosetta/react/internal';
import { withOverrides } from '@mosetta/content/preview';
import type { TOverrides } from '@mosetta/content/preview';
import { useComponent, usePreviewType, PALETTE_PREVIEW, useSettings } from '@mosetta/react';
import { parseReference } from '@mosetta/react/internal';
import { useDi } from '@mosetta/react';
import { PAGE_MANAGER_TOKEN, REF_VIEWS_TOKEN } from '@mosetta/runtime/client';
import { useEffect, useRef } from 'react';
import { PreviewAgent, PreviewDomInspector } from './previewAgent';
import { PreviewLandingTree } from './landing';
import { PreviewStandInTree } from './standIn';
import { PreviewBridgeProtocol, STAND_IN_ATTRIBUTE } from './previewBridgeCommon';
import type { ILandingPlace } from './previewBridgeCommon';

/**
 * What a SERVICE module shows as its preview: not its representation (it has none), but what it
 * is for — the rule for every distribution component without a face.
 */
function BridgeAbout() {
  return (
    <div style={{ padding: '4px 2px', maxWidth: '260px', color: 'var(--nc-muted)', fontSize: '13px', lineHeight: 1.5 }}>
      Service module: the editor’s agent inside the live page preview. It connects the page realm
      to the workbench overlay — geometry, selection, live tree updates — and draws nothing itself.
    </div>
  );
}

function BridgeLive({ disconnected }: { disconnected: readonly string[] }) {
  // the page MANAGER is how a new tree reaches a mounted application: the editor sends the tree
  // it holds, this puts it where the root component reads from, and react does the rest
  const pageManager = useDi(PAGE_MANAGER_TOKEN);
  // the editor's views of reference providers land in the store every application is born with
  const views = useDi(REF_VIEWS_TOKEN);
  // this module's own full name — the node to carry over every incoming tree
  const self = PreviewBridgeProtocol.bridgeIdOf(useComponent().reference);
  // where a block is about to go: every tree that arrives meanwhile gets the landing space too
  const landing = useRef<ILandingPlace | null>(null);

  useEffect(() => {
    const agent = new PreviewAgent({
      // the editor's tree names a disconnected distribution's blocks as they are: here they stand
      // in, as in the server's first render (standIn.ts)
      // in a look with draft blocks, the tree the editor holds names the blocks as released: led
      // to their drafts here as the page the realm was born with was (its envelope's leads)
      applyPage: (page) => {
        const current = pageManager.getCurrentPage();
        const overridden = withOverrides(page, (current as { overrides?: TOverrides }).overrides);
        const merged = PreviewDomInspector.withAgentNode(current, overridden, self);
        const withPlaceholders = PreviewStandInTree.withStandIns(merged, disconnected, self);
        pageManager.setCurrentPage(PreviewLandingTree.withLanding(withPlaceholders, landing.current, self));
      },
      applyLanding: (at) => {
        landing.current = at;
        pageManager.setCurrentPage(PreviewLandingTree.withLanding(pageManager.getCurrentPage(), at, self));
      },
      applyViews: (next) => views.set(next),
    });
    agent.start();
    return () => agent.stop();
  }, [pageManager, views, self, disconnected]);
  return null;
}

/**
 * A STAND-IN for a block whose distribution the project disconnected (standIn.ts): the site shows
 * nothing there, the editor shows this — the block's name and why it is not on the site. Which
 * distribution it was, by its title, the editor's settings say (the realm knows no titles).
 */
function StandIn({ reference }: { reference: string }) {
  let name = reference;
  try {
    ({ name } = parseReference(reference));
  } catch {
    // fallback: a reference that is no module's (a prefab's) is shown as it is
  }
  return (
    <div {...{ [STAND_IN_ATTRIBUTE]: reference }}
         style={{
           display: 'flex',
           flexDirection: 'column',
           gap: '4px',
           boxSizing: 'border-box',
           minHeight: '64px',
           padding: '12px 16px',
           border: '1px dashed var(--nc-border-strong, currentColor)',
           borderRadius: '6px',
           background: 'repeating-linear-gradient(135deg, var(--nc-surface, transparent) 0 8px, var(--nc-surface-2, color-mix(in srgb, currentColor 6%, transparent)) 8px 16px)',
           color: 'var(--nc-muted)',
           font: '13px/1.45 ui-sans-serif, system-ui, sans-serif',
           justifyContent: 'center',
         }}>
      <strong style={{ color: 'var(--nc-ink)', fontWeight: 600 }}>{name}</strong>
      <span>Its tile palette is disconnected from this project — the site does not show this block.</span>
    </div>
  );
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

const NONE: readonly string[] = [];

// By the preview's TYPE, never the flag: a FULL-APP preview (the canvas realm) is exactly where
// this module WORKS — branching on useIsPreviewMode() would turn the agent into a description
// card at its own workplace. Only a palette specimen means there is no realm to serve.
function BridgeComponent() {
  const { landing, standIn, disconnected } = useSettings<{ landing?: boolean; standIn?: string; disconnected?: readonly string[] }>();
  const type = usePreviewType();
  if (landing) return <LandingSpace />;
  if (standIn) return <StandIn reference={standIn} />;
  return type === PALETTE_PREVIEW ? <BridgeAbout /> : <BridgeLive disconnected={disconnected ?? NONE} />;
}

export default markInternalTile(defineComponentSide({
  Component: BridgeComponent,
  defaultSettings() {
    return {};
  },
}));
