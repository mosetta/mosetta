// EDITOR TOOLS (ADR-0062): a tool is a BLOCK placed in the workbench shell's `tools` slot. The
// shell does not render it — it hands the canvases the list of tool nodes (EDITOR_TOOLS_TOKEN);
// a canvas gives each a button on its bar and, pressed, mounts the node over its stage, in a DI
// scope holding what the tool works on (CANVAS_TOOL_TOKEN). Both tokens are found by NAME: a tool
// of another distribution declares them under the same names.
//
// A tool node is `lazy`: its module stays out of the workbench pages' preloads and loads when the
// button is first pressed.
import { SingleDiToken } from '@mosetta/di';
import type { EditingSession } from '@mosetta/content';

/** a tool as the shell holds it: a node of its `tools` slot */
export interface IToolNode {
  readonly id: string;
  readonly reference: string;
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
}

/** the tools the workbench offers — the shell's `tools` slot, as nodes */
export interface IEditorTools {
  list(): readonly IToolNode[];
}

export const EDITOR_TOOLS_TOKEN = new SingleDiToken<IEditorTools>('MOSETTA_EDITOR_TOOLS');

/** what a tool mounted over a canvas works on */
export interface ICanvasToolContext {
  /** the canvas's session: the draft (or revision) shown, its edits, undo */
  readonly session: EditingSession;
  /** the document as a reader gets it — the canvas's preview address without the editor's agent */
  previewHref(): string;
  /**
   * the font faces the canvas's preview has loaded (its `document.fonts`) — which of the fonts a
   * page declares its text actually uses — once the preview's document is in and its fonts are
   * ready (a tool opened from the address comes before the preview); empty where the frame cannot
   * be read or does not come in time
   */
  loadedFonts(): Promise<readonly { family: string; weight: string; style: string; unicodeRange: string }[]>;
  /**
   * what of the tool is open, in the tool's own words, as it said it last — the workbench keeps it
   * in the address for the document in front, so a reload or a shared link opens the same; null:
   * nothing said yet
   */
  readState(): string | null;
  writeState(state: string | null): void;
  /** put the tool away */
  close(): void;
}

export const CANVAS_TOOL_TOKEN = new SingleDiToken<ICanvasToolContext>('MOSETTA_CANVAS_TOOL');

/** the slot of the shell that holds the tools */
export const TOOLS_SLOT = 'tools';

/** the tool nodes among a block's children */
export function toolNodesOf<T extends IToolNode>(children: readonly T[]): T[] {
  return children.filter((child) => child.slot === TOOLS_SLOT);
}

/** what a tool's button says: its node's `label`, else its block's name */
export function toolLabelOf(node: IToolNode): string {
  const label = node.settings?.label;
  if (typeof label === 'string' && label.trim()) return label.trim();
  return /_n_(.+?)_v_/.exec(node.reference)?.[1] ?? node.reference;
}
