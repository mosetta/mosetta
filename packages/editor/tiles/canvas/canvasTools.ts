// Editor tools contract: workbench shell tools slot and per-canvas tool DI context.
import { SingleDiToken } from '@mosetta/di';
import type { EditingSession } from '@mosetta/content';
import { parseBlueprintRef } from '@mosetta/runtime/naming';

export interface IToolNode {
  readonly id: string;
  readonly reference: string;
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
}

export interface IEditorTools {
  list(): readonly IToolNode[];
}

export const EDITOR_TOOLS_TOKEN = new SingleDiToken<IEditorTools>('@mosetta/editor/editor-tools');

export interface ICanvasToolContext {
  readonly session: EditingSession;
  previewHref(): string;
  loadedFonts(): Promise<readonly { family: string; weight: string; style: string; unicodeRange: string }[]>;
  readState(): string | null;
  writeState(state: string | null): void;
  close(): void;
}

export const CANVAS_TOOL_TOKEN = new SingleDiToken<ICanvasToolContext>('@mosetta/editor/canvas-tool');
export const TOOLS_SLOT = 'tools';

/** Filters and labels workbench tool nodes declared in the shell's `tools` slot. */
export class CanvasTools {
  static nodesOf<T extends IToolNode>(children: readonly T[]): T[] {
    return children.filter((child) => child.slot === TOOLS_SLOT);
  }

  static labelOf(node: IToolNode): string {
    const label = node.settings?.label;
    if (typeof label === 'string' && label.trim()) return label.trim();
    return parseBlueprintRef(node.reference)?.tile ?? node.reference;
  }
}
