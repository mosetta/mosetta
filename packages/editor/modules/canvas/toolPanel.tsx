// An EDITOR TOOL over the canvas (ADR-0062, canvasTools.ts): the tool's node mounted over the stage
// — the tree beside the canvas stays in sight — in a DI scope of its own that holds what the tool
// works on. Each canvas mounts its own copy under an id of its own: two tabs with the tool open
// are two tools, not one node twice.
import { ModuleTreeNodeRenderer, ProvideDiScope, useDi, useDiScope } from '@mosetta/react';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import type { EditingSession } from '@mosetta/content';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { CANVAS_TOOL_TOKEN } from './canvasTools';
import type { IToolNode } from './canvasTools';

export function ToolPanel({ node, instance, session, previewHref, frame, state, onClose }: {
  node: IToolNode;
  /** the canvas's own name — the mounted node's id is the tool's and this */
  instance: string;
  session: EditingSession;
  previewHref: string;
  /** the canvas's preview frame */
  frame: RefObject<HTMLIFrameElement | null>;
  /** where the tool's own state is kept — the canvas hands it to the workbench's address */
  state: { read(): string | null; write(state: string | null): void };
  onClose: () => void;
}) {
  const di = useDi(DI_CONTAINER_TOKEN);
  const parentScope = useDiScope();
  // read through, so the scope made once keeps answering the current ones
  const href = useRef(previewHref);
  href.current = previewHref;
  const close = useRef(onClose);
  close.current = onClose;
  const kept = useRef(state);
  kept.current = state;
  const [scope] = useState(() => {
    const toolScope = new BlockScope(parentScope);
    di.registerScope(toolScope);
    di.registerValueOfToken(CANVAS_TOOL_TOKEN, {
      session,
      previewHref: () => href.current,
      loadedFonts: () => {
        try {
          const fonts = frame.current?.contentWindow?.document.fonts;
          return fonts ? [...fonts].filter((face) => face.status === 'loaded').map(({ family, weight, style, unicodeRange }) => ({ family, weight, style, unicodeRange })) : [];
        } catch {
          return []; // a frame of another origin keeps its document to itself
        }
      },
      readState: () => kept.current.read(),
      writeState: (next: string | null) => kept.current.write(next),
      close: () => close.current(),
    }, toolScope);
    return toolScope;
  });
  useEffect(() => () => di.disposeScope(scope), [di, scope]);
  const mounted = useMemo(() => ({
    id: `${node.id}-${instance}`,
    reference: node.reference,
    children: [],
    ...(node.settings ? { settings: node.settings } : {}),
  }), [node.id, node.reference, node.settings, instance]);
  return (
    <div className="canvas-view__tool"
         data-test-id="canvas-tool"
         data-tool={node.id}>
      <ProvideDiScope scope={scope}>
        <ModuleTreeNodeRenderer moduleTreeNode={mounted}
                                inheritedSsr={false} />
      </ProvideDiScope>
    </div>
  );
}
