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
import { CANONICAL_REFERENCE_RE, EditingSession, IBlueprintNodeDoc } from '@mosetta/content';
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

export function serializeBlocks(blocks: readonly IBlueprintNodeDoc[]): string {
  return JSON.stringify({ mosetta: CLIPBOARD_MARK, version: 1, blocks });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

interface IRawNodeShape {
  readonly id: string;
  readonly reference: string;
  readonly children: readonly unknown[];
  readonly slot?: string;
  readonly settings?: Record<string, unknown>;
  readonly ssr?: boolean;
}

function validateNodeShape(node: unknown): IRawNodeShape | null {
  if (!isPlainObject(node)) return null;
  const { id, reference, children, slot, settings, ssr } = node;
  if (typeof id !== 'string' || !id) return null;
  if (typeof reference !== 'string' || !CANONICAL_REFERENCE_RE.test(reference)) return null;
  if (!Array.isArray(children)) return null;
  if (slot !== undefined && (typeof slot !== 'string' || !slot)) return null;
  if (settings !== undefined && !isPlainObject(settings)) return null;
  if (ssr !== undefined && typeof ssr !== 'boolean') return null;
  return { id, reference, children, slot, settings, ssr };
}

/**
 * Rebuild one arriving node from its KNOWN fields alone, or refuse it.
 */
function sanitizeNode(node: unknown, depth: number, budget: { left: number }): IBlueprintNodeDoc | null {
  if (depth > MAX_BLOCK_DEPTH || budget.left <= 0) return null;
  budget.left -= 1;
  const shape = validateNodeShape(node);
  if (!shape) return null;
  const children: IBlueprintNodeDoc[] = [];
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
export function parseBlocks(text: string): IBlueprintNodeDoc[] | null {
  try {
    const envelope = JSON.parse(text) as { mosetta?: unknown; blocks?: unknown };
    if (envelope?.mosetta !== CLIPBOARD_MARK || !Array.isArray(envelope.blocks) || !envelope.blocks.length) {
      return null;
    }
    const budget = { left: MAX_BLOCK_NODES };
    const blocks: IBlueprintNodeDoc[] = [];
    for (const raw of envelope.blocks) {
      const clean = sanitizeNode(raw, 1, budget);
      if (!clean) return null;
      blocks.push(clean);
    }
    return blocks;
  } catch {
    // fallback: clipboard text that is not valid JSON falls through to plain-text paste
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
    // a block's VARIANT (its page's "Copy as JSON") is for an editor facet, not words for a page:
    // say where the block itself is copied instead of pasting a paragraph of braces
    if (isVariantSource(text)) {
      event.preventDefault();
      this.notices?.show('refuse', 'That is a block’s variant as JSON, for its .editor.tsx — “Copy block” copies the block itself');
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

export const EDITING_CLIPBOARD_TOKEN = new SingleDiToken<EditingClipboard>('@mosetta/editor/editing-clipboard');

export function ensureEditingClipboard(di: DiContainer, session: EditingSession): void {
  if (typeof window === 'undefined') return; // ssr render has no clipboard to listen for
  if (di.hasByToken(EDITING_CLIPBOARD_TOKEN)) return;
  if (di.hasByToken(PREVIEW_TYPE_TOKEN) && di.getByToken(PREVIEW_TYPE_TOKEN) !== null) return;
  di.registerValueOfToken(EDITING_CLIPBOARD_TOKEN, new EditingClipboard(session, noticesOf(di), di));
}
