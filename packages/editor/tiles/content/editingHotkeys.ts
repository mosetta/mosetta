// Ctrl+Z / Ctrl+Shift+Z (and their Cmd twins) for the editing session — a service of the
// workbench, brought into being the way the session and the autosave are: by whichever widget
// touches the session first, owned by none of them (a closed panel takes nothing with it).
//
// Armed ONLY in the real workbench (PREVIEW_TYPE null): a palette specimen runs its own session
// in the same window, and a listener per specimen would undo in every demo at once.
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { EditingSession } from '@mosetta/content';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { EditingNotices, noticesOf } from './editingNotices';

/**
 * Whether the event was born inside a form control or anything contenteditable — such a field
 * keeps its own native undo/copy/paste, and the session never hears about it. Duck-typed on
 * purpose: `instanceof HTMLElement` names one realm's class, and an element from another realm
 * is no instance of it.
 */
export function fieldOwnsEvent(target: unknown): boolean {
  const element = target as { tagName?: unknown; isContentEditable?: unknown } | null;
  if (element?.isContentEditable === true) return true;
  return typeof element?.tagName === 'string' && /^(input|textarea|select)$/i.test(element.tagName);
}

export class EditingHotkeys {
  constructor(
    private readonly session: EditingSession,
    private readonly notices: EditingNotices | null,
  ) {
    window.addEventListener('keydown', this.onKeyDown);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    // Escape leaves the move mode — the one mode with nothing else to leave it by keyboard
    if (event.key === 'Escape' && this.session.snapshot().movingNodeId !== null) {
      event.preventDefault();
      this.session.cancelMove();
      return;
    }
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z') return;
    event.preventDefault();
    // a notice only for a step that HAPPENED — an empty stack stays silent
    const before = this.session.snapshot().doc;
    if (event.shiftKey) this.session.redo();
    else this.session.undo();
    if (this.session.snapshot().doc === before) return;
    if (event.shiftKey) this.notices?.show('redo', 'Redone');
    else this.notices?.show('undo', 'Undone');
  };
}

export const EDITING_HOTKEYS_TOKEN = new SingleDiToken<EditingHotkeys>('@mosetta/editor/editing-hotkeys');

export function ensureEditingHotkeys(di: DiContainer, session: EditingSession): void {
  if (typeof window === 'undefined') return; // ssr render has no keys to listen for
  if (di.hasByToken(EDITING_HOTKEYS_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  di.registerValueOfToken(EDITING_HOTKEYS_TOKEN, new EditingHotkeys(session, noticesOf(di)));
}
