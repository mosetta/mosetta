// Quick document picker popover and tree-column splitter for the workbench editor page.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { BlueprintNodeRenderer } from '@mosetta/react/internal';
import type { TContentKind } from '@mosetta/content';
import type { ITileReference } from '@mosetta/core';
import { siblingReference } from '../content/moduleSiblings';
import { TREE_WIDTH_MAX, TREE_WIDTH_MIN } from '../workbench/workspace';
import type { Workspace } from '../workbench/workspace';

export function OpenedTile({ own, name, id, settings }: {
  own: ITileReference; name: string; id: string; settings?: Record<string, unknown>;
}): ReactElement {
  return (
    <BlueprintNodeRenderer moduleTreeNode={{
      id,
      reference: siblingReference(own, name),
      children: [],
      ...(settings ? { settings } : {}),
    }}
                           inheritedSsr={false} />
  );
}

export function QuickPicker({ workspace, kind, own }: { workspace: Workspace; kind: TContentKind; own: ITileReference }): ReactElement {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!el) return undefined;
    const doc = el.ownerDocument;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Element | null;
      if (target && (
        el.contains(target)
        || target.closest('[data-test-id="workbench-tab-new"], [data-nc-dialog], [data-select-menu], .pages-panel__modal-overlay')
      )) return;
      workspace.closePicker();
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (doc.querySelector('[data-nc-dialog], [data-select-menu], .pages-panel__modal-overlay')) return;
      workspace.closePicker();
    };
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('keydown', onKeyDown);
    };
  }, [el, workspace]);
  return (
    <>
      <div className="workbench__picker-backdrop"
           data-test-id="workbench-picker-backdrop"
           onPointerDown={() => workspace.closePicker()} />
      <div ref={setEl}
           className="workbench__picker"
           role="dialog"
           aria-label={kind === 'prefabs' ? 'Open a prefab' : 'Open a page'}
           data-test-id="workbench-picker"
           data-kind={kind}>
        <div className="workbench__picker-switch"
             role="tablist">
          {(['pages', 'prefabs'] as const).map((choice) => (
            <button key={choice}
                    type="button"
                    role="tab"
                    className={`workbench__picker-choice${kind === choice ? ' workbench__picker-choice--on' : ''}`}
                    aria-selected={kind === choice}
                    data-test-id={`workbench-picker-${choice}`}
                    onClick={() => {
                      if (kind !== choice) workspace.togglePicker(choice);
                    }}>
              {choice === 'pages' ? 'Pages' : 'Prefabs'}
            </button>
          ))}
        </div>
        <div className="workbench__picker-list">
          <OpenedTile own={own}
                      name="pagesPanel"
                      id={`wb-picker-${kind}`}
                      settings={{ kind, compact: true }} />
        </div>
      </div>
    </>
  );
}

export function TreeSplitter({ width, onPreview, onCommit }: {
  width: number; onPreview: (width: number | null) => void; onCommit: (width: number) => void;
}): ReactElement {
  const drag = useRef<{ startX: number; startWidth: number; width: number } | null>(null);
  const fit = (value: number): number => Math.min(TREE_WIDTH_MAX, Math.max(TREE_WIDTH_MIN, Math.round(value)));
  return (
    <div className="workbench__splitter"
         role="separator"
         aria-orientation="vertical"
         aria-label="Resize the tree"
         aria-valuenow={width}
         data-test-id="workbench-splitter"
         data-tooltip="Drag to make the tree wider or narrower — remembered for this page"
         onPointerDown={(e) => {
           if (e.button !== 0) return;
           e.preventDefault();
           drag.current = { startX: e.clientX, startWidth: width, width };
           e.currentTarget.setPointerCapture?.(e.pointerId);
           onPreview(width);
         }}
         onPointerMove={(e) => {
           if (!drag.current) return;
           drag.current.width = fit(drag.current.startWidth + (e.clientX - drag.current.startX));
           onPreview(drag.current.width);
         }}
         onPointerUp={(e) => {
           if (!drag.current) return;
           const committed = drag.current.width;
           drag.current = null;
           e.currentTarget.releasePointerCapture?.(e.pointerId);
           onPreview(null);
           onCommit(committed);
         }}
         onPointerCancel={() => {
           drag.current = null;
           onPreview(null);
         }} />
  );
}
