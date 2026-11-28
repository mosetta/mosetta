// CHANGING A SITE'S NOTES, as an assistant asks it — the words of the platform's MCP server's
// edit_notes: exact replacements, a line added, or the whole text over the revision read. The
// notes themselves are the site's memory module's (the editor's own code).
import { NOTES_MAX } from '@mosetta/host-platform/notes';
import type { INotes } from '@mosetta/host-platform/notes';
import { McpToolError } from '../errors';

const EDIT = {
  type: 'object',
  properties: {
    old: { type: 'string', description: 'the exact words to replace — found once in the notes' },
    new: { type: 'string', description: 'what they become ("" removes them)' },
  },
  required: ['old', 'new'],
  additionalProperties: false,
};

/** What edit_notes asks: exact replacements, a line or more added, or the whole new text by the revision read. */
export const EDIT_NOTES_SCHEMA = {
  edits: { type: 'array', items: EDIT, description: 'exact replacements, in order' },
  append: { type: 'string', description: 'added at the end, on a line of its own' },
  text: { type: 'string', description: 'the whole new notes — read them first (read_notes) and name the rev you read' },
  rev: { type: 'integer', description: 'with text: the rev read_notes gave' },
} as const;

export const EDIT_NOTES_DESCRIPTION = `Changes the project's notes — at most ${NOTES_MAX} characters, markdown. Give exact replacements (edits), a line or more to add at the end (append), or the whole new text (text). `
  + 'Prefer edits and append: they keep what an editor wrote meanwhile.';

interface INotesEditCandidate {
  readonly old?: unknown;
  readonly new?: unknown;
}

/**
 * Pure notes editing semantics shared by MCP tools and the editor's memory actions:
 * applies exact-match replacements, appends lines, or replaces full text guarded by `rev`.
 */
export class McpNotesToolset {
  static readonly schema = EDIT_NOTES_SCHEMA;

  static readonly description = EDIT_NOTES_DESCRIPTION;

  /** Computes the next notes text from `held` and tool `args`, throwing `McpToolError` on invalid edits. */
  static editedNotes(held: INotes, args: Readonly<Record<string, unknown>>): string {
    const edits = Array.isArray(args.edits) ? args.edits as INotesEditCandidate[] : [];
    const append = typeof args.append === 'string' ? args.append.trim() : '';
    const whole = typeof args.text === 'string' ? args.text : null;
    McpNotesToolset.assertValidCombination(held, args.rev, { whole, hasEdits: edits.length > 0, hasAppend: Boolean(append) });
    let text = whole ?? held.text;
    for (const [index, edit] of edits.entries()) {
      text = McpNotesToolset.applySingleEdit(text, edit, index);
    }
    if (!append) return text;
    return text.trim() ? `${text.trimEnd()}\n${append}` : append;
  }

  private static assertValidCombination(
    held: INotes,
    rev: unknown,
    mode: { readonly whole: string | null; readonly hasEdits: boolean; readonly hasAppend: boolean },
  ): void {
    const { whole, hasEdits, hasAppend } = mode;
    if (whole === null && !hasEdits && !hasAppend) {
      throw new McpToolError('give edits, append or text');
    }
    if (whole !== null && (hasEdits || hasAppend)) {
      throw new McpToolError('text replaces the whole notes: give it alone');
    }
    if (whole !== null && rev !== undefined && rev !== held.rev) {
      throw new McpToolError(`the notes changed since rev ${JSON.stringify(rev)} (now ${held.rev}) — read them again`);
    }
  }

  private static applySingleEdit(text: string, edit: INotesEditCandidate | undefined, index: number): string {
    if (typeof edit?.old !== 'string' || !edit.old || typeof edit.new !== 'string') {
      throw new McpToolError(`edits[${index}]: old and new words`);
    }
    const at = text.indexOf(edit.old);
    if (at < 0) throw new McpToolError(`edits[${index}]: these words are not in the notes — read them again`);
    if (text.indexOf(edit.old, at + 1) >= 0) {
      throw new McpToolError(`edits[${index}]: these words are in the notes more than once — give more of them`);
    }
    return text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
  }
}

/** @deprecated Use `McpNotesToolset.editedNotes` instead. */
export function editedNotes(held: INotes, args: Readonly<Record<string, unknown>>): string {
  return McpNotesToolset.editedNotes(held, args);
}
