// Copy/paste of tree structure THROUGH THE OS CLIPBOARD — which is what makes it work between
// tabs (and between pages): what travels is a text/plain JSON envelope with a marker, so a paste
// recognises its own kind and leaves anybody else's text alone.
//
// Two doors, one meaning. The keyboard goes through the NATIVE copy/paste events — their
// clipboardData is synchronous and needs no permission; the toolbar buttons cannot raise those,
// so they go through navigator.clipboard (see canvas). Both end in the same session methods:
// copySelection() builds the picked forest, pasteNodes() inserts it as ONE undoable step.
//
// A service of the workbench, brought into being the way the session, the autosave and the
// hotkeys are — and armed only in the real workbench (a palette specimen shares the window).
import { DiContainer, SingleDiToken } from '@distrojs/di';
import { EditingSession, IModuleTreeNodeDoc } from '@distrojs/content';
import { PREVIEW_TYPE_TOKEN } from '@distrojs/runtime/client';
import { fieldOwnsEvent } from './editingHotkeys';

const CLIPBOARD_MARK = 'distrojs:blocks';

export function serializeBlocks(blocks: readonly IModuleTreeNodeDoc[]): string {
  return JSON.stringify({ distrojs: CLIPBOARD_MARK, version: 1, blocks });
}

/** minimal shape guard — the deep validation stays where it always was, on the draft's save */
function looksLikeNode(node: unknown): node is IModuleTreeNodeDoc {
  const shape = node as { id?: unknown; reference?: unknown; children?: unknown } | null;
  return typeof shape?.id === 'string'
    && typeof shape.reference === 'string'
    && Array.isArray(shape.children)
    && shape.children.every(looksLikeNode);
}

/** the blocks inside a clipboard text, or null for anything that is not our envelope */
export function parseBlocks(text: string): IModuleTreeNodeDoc[] | null {
  try {
    const envelope = JSON.parse(text) as { distrojs?: unknown; blocks?: unknown };
    if (envelope?.distrojs !== CLIPBOARD_MARK || !Array.isArray(envelope.blocks)) return null;
    return envelope.blocks.length && envelope.blocks.every(looksLikeNode) ? envelope.blocks : null;
  } catch {
    return null;
  }
}

export class EditingClipboard {
  constructor(private readonly session: EditingSession) {
    window.addEventListener('copy', this.onCopy);
    window.addEventListener('cut', this.onCut);
    window.addEventListener('paste', this.onPaste);
  }

  /** nothing of ours to copy → the native copy proceeds untouched (text selection stays usable) */
  private readonly onCopy = (event: ClipboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    const blocks = this.session.copySelection();
    if (!blocks.length || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', serializeBlocks(blocks));
  };

  /** a cut is the same envelope — written FIRST, then the picked regions leave the page whole */
  private readonly onCut = (event: ClipboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    const blocks = this.session.copySelection();
    if (!blocks.length || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', serializeBlocks(blocks));
    this.session.removeSelection();
  };

  /** anything that is not our envelope is not ours to handle */
  private readonly onPaste = (event: ClipboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    const text = event.clipboardData?.getData('text/plain');
    const blocks = text ? parseBlocks(text) : null;
    if (!blocks) return;
    event.preventDefault();
    this.session.pasteNodes(blocks);
  };
}

export const EDITING_CLIPBOARD_TOKEN = new SingleDiToken<EditingClipboard>('EDITING_CLIPBOARD_TOKEN');

export function ensureEditingClipboard(di: DiContainer, session: EditingSession): void {
  if (typeof window === 'undefined') return; // ssr render has no clipboard to listen for
  if (di.hasByToken(EDITING_CLIPBOARD_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  di.registerValueOfToken(EDITING_CLIPBOARD_TOKEN, new EditingClipboard(session));
}
