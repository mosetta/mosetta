// An EDITOR TOOL over the canvas (canvasTools.ts): the tool's node mounted over the stage
// — the tree beside the canvas stays in sight — in a DI scope of its own that holds what the tool
// works on. Each canvas mounts its own copy under an id of its own: two tabs with the tool open
// are two tools, not one node twice.
import { useDi } from '@mosetta/react';
import { BlueprintNodeRenderer, ProvideDiScope, useDiScope } from '@mosetta/react/internal';
import { BlockScope, DI_CONTAINER_TOKEN } from '@mosetta/di';
import type { EditingSession } from '@mosetta/content';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import { CANVAS_TOOL_TOKEN } from './canvasTools';
import type { IToolNode } from './canvasTools';

/** how long a tool waits for the preview's fonts before it reads none — a cold workbench brings its preview in seconds */
const FONTS_PATIENCE_MS = 30_000;

export function ToolPanel({ node, instance, session, previewHref, frame, state, onClose }: {
  readonly node: IToolNode;
  readonly instance: string;
  readonly session: EditingSession;
  readonly previewHref: string;
  readonly frame: RefObject<HTMLIFrameElement | null>;
  readonly state: { read(): string | null; write(state: string | null): void };
  readonly onClose: () => void;
}): ReactElement {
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
      loadedFonts: async () => {
        const deadline = Date.now() + FONTS_PATIENCE_MS;
        for (;;) {
          let document: Document | null | undefined;
          try {
            document = frame.current?.contentWindow?.document;
          } catch {
            // fallback: a cross-origin preview frame keeps its document private
            return [];
          }
          // the preview's own document, not the blank one a frame starts with
          if (document && document.readyState === 'complete' && document.location.href !== 'about:blank') {
            const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
            if (!fonts) return [];
            await fonts.ready;
            return [...fonts].filter((face) => face.status === 'loaded').map(({ family, weight, style, unicodeRange }) => ({ family, weight, style, unicodeRange }));
          }
          if (Date.now() > deadline) return [];
          await new Promise((resolve) => setTimeout(resolve, 200));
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
        <BlueprintNodeRenderer moduleTreeNode={mounted}
                               inheritedSsr={false} />
      </ProvideDiScope>
    </div>
  );
}
