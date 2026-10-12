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
import { DiContainer, SingleDiToken } from '@mosetta/di';
import { CANONICAL_REFERENCE_RE, EditingSession, IModuleTreeNodeDoc } from '@mosetta/content';
import { PREVIEW_TYPE_TOKEN } from '@mosetta/runtime/client';
import { fieldOwnsEvent } from './editingHotkeys';
import { blocksLabel, EditingNotices, noticesOf } from './editingNotices';
import { vocabularyFromDoc, vocabularyOf } from './blockVocabulary';
import { blocksFromText, hasText } from './pasteText';
import { isVariantSource } from './blockVariants';

const CLIPBOARD_MARK = 'mosetta:blocks';

/** guards against depth bombs — ours AND every recursive walk downstream of a paste */
const MAX_BLOCK_DEPTH = 64;

/** …and against sheer size: nobody pastes two thousand blocks on purpose */
const MAX_BLOCK_NODES = 2000;

/** settings keys that would land as magic properties in naive consumers — never let them in */
const POISON_KEYS = ['__proto__', 'constructor', 'prototype'];

export function serializeBlocks(blocks: readonly IModuleTreeNodeDoc[]): string {
  return JSON.stringify({ mosetta: CLIPBOARD_MARK, version: 1, blocks });
}

/**
 * Rebuild one arriving node from its KNOWN fields alone, or refuse it. The clipboard is a TRUST
 * BOUNDARY — any program can write it, and the marker only says "shaped like ours", not "sane".
 * The invariant this enforces: whatever a paste admits must also pass the server's zod on the
 * next autosave — a paste that bricks the saving of the draft is worse than no paste at all.
 * So: canonical reference, typed fields, junk keys dropped, depth and node budgets enforced.
 */
function sanitizeNode(node: unknown, depth: number, budget: { left: number }): IModuleTreeNodeDoc | null {
  if (depth > MAX_BLOCK_DEPTH || budget.left <= 0) return null;
  budget.left -= 1;
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return null;
  const shape = node as {
    id?: unknown; reference?: unknown; children?: unknown;
    slot?: unknown; settings?: unknown; ssr?: unknown;
  };
  if (typeof shape.id !== 'string' || !shape.id) return null;
  if (typeof shape.reference !== 'string' || !CANONICAL_REFERENCE_RE.test(shape.reference)) return null;
  if (!Array.isArray(shape.children)) return null;
  if (shape.slot !== undefined && (typeof shape.slot !== 'string' || !shape.slot)) return null;
  if (shape.settings !== undefined
    && (typeof shape.settings !== 'object' || shape.settings === null || Array.isArray(shape.settings))) return null;
  if (shape.ssr !== undefined && typeof shape.ssr !== 'boolean') return null;
  const children: IModuleTreeNodeDoc[] = [];
  for (const child of shape.children) {
    const clean = sanitizeNode(child, depth + 1, budget);
    if (!clean) return null;
    children.push(clean);
  }
  const settings = shape.settings === undefined
    ? undefined
    : Object.fromEntries(Object.entries(shape.settings).filter(([key]) => !POISON_KEYS.includes(key)));
  return {
    id: shape.id,
    reference: shape.reference,
    children,
    ...(shape.slot !== undefined ? { slot: shape.slot } : {}),
    ...(settings !== undefined ? { settings } : {}),
    ...(shape.ssr !== undefined ? { ssr: shape.ssr } : {}),
  };
}

/**
 * The blocks inside a clipboard text, or null for anything that is not our envelope — or IS our
 * envelope with anything rotten inside: one bad node refuses the whole paste (all or nothing;
 * half a structure appearing on the page would be the confusing outcome).
 */
export function parseBlocks(text: string): IModuleTreeNodeDoc[] | null {
  try {
    const envelope = JSON.parse(text) as { mosetta?: unknown; blocks?: unknown };
    if (envelope?.mosetta !== CLIPBOARD_MARK || !Array.isArray(envelope.blocks) || !envelope.blocks.length) {
      return null;
    }
    const budget = { left: MAX_BLOCK_NODES };
    const blocks: IModuleTreeNodeDoc[] = [];
    for (const raw of envelope.blocks) {
      const clean = sanitizeNode(raw, 1, budget);
      if (!clean) return null;
      blocks.push(clean);
    }
    return blocks;
  } catch {
    return null;
  }
}

export class EditingClipboard {
  constructor(
    private readonly session: EditingSession,
    private readonly notices: EditingNotices | null,
    private readonly di: DiContainer | null = null,
  ) {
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
    this.notices?.show('copy', blocksLabel('Copied', blocks.length));
  };

  /** a cut is the same envelope — written FIRST, then the picked regions leave the page whole */
  private readonly onCut = (event: ClipboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    const blocks = this.session.copySelection();
    if (!blocks.length || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', serializeBlocks(blocks));
    this.session.removeSelection();
    this.notices?.show('cut', blocksLabel('Cut', blocks.length));
  };

  /**
   * Two kinds of paste, one door: our envelope lands as the blocks it carries; any other TEXT
   * becomes blocks by the writing splitter (paragraphs, headings, lists, quotes) — the way an
   * article written elsewhere enters the page. A field keeps its own paste (text goes INTO it).
   */
  private readonly onPaste = (event: ClipboardEvent): void => {
    if (fieldOwnsEvent(event.target)) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const blocks = text ? parseBlocks(text) : null;
    if (blocks) {
      event.preventDefault();
      this.session.pasteNodes(blocks);
      this.notices?.show('paste', blocksLabel('Pasted', blocks.length));
      return;
    }
    if (!hasText(text) || !this.session.snapshot().doc) return;
    // a block's variant AS CODE (its page's "Copy as code") is for an editor facet, not for words
    // on a page: say where the block itself is copied instead of pasting a paragraph of braces
    if (isVariantSource(text)) {
      event.preventDefault();
      this.notices?.show('refuse', 'That is a variant as code, for the block’s .editor.tsx — “Copy block” copies the block itself');
      return;
    }
    const vocab = this.textVocabulary();
    if (!vocab) {
      // nothing to build with: say so instead of silently swallowing a paste
      this.notices?.show('paste', 'Open the Palette once — then text pastes as blocks');
      return;
    }
    const built = blocksFromText(text, vocab);
    if (!built.length) return;
    event.preventDefault();
    this.session.pasteNodes(built);
    this.notices?.show('paste', `${blocksLabel('Pasted', built.length)} from text`);
  };

  /** the catalog's word first (the palette registers it), the page's own blocks otherwise */
  private textVocabulary() {
    const fromDi = this.di ? vocabularyOf(this.di) : null;
    if (fromDi) return fromDi;
    const doc = this.session.snapshot().doc;
    return doc ? vocabularyFromDoc(doc) : null;
  }
}

export const EDITING_CLIPBOARD_TOKEN = new SingleDiToken<EditingClipboard>('EDITING_CLIPBOARD_TOKEN');

export function ensureEditingClipboard(di: DiContainer, session: EditingSession): void {
  if (typeof window === 'undefined') return; // ssr render has no clipboard to listen for
  if (di.hasByToken(EDITING_CLIPBOARD_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  di.registerValueOfToken(EDITING_CLIPBOARD_TOKEN, new EditingClipboard(session, noticesOf(di), di));
}
