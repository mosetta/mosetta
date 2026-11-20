// CHANGING A SITE'S NOTES, as an assistant asks it — the words of the platform's MCP server's
// edit_notes: exact replacements, a line added, or the whole text over the revision read. The
// notes themselves are the site's memory module's (the editor's own code).
import { NOTES_MAX } from '@mosetta/host-platform/notes';
import type { INotes } from '@mosetta/host-platform/notes';
import { McpToolError } from '../protocol/mcp';

const EDIT = {
  type: 'object',
  properties: {
    old: { type: 'string', description: 'the exact words to replace — found once in the notes' },
    new: { type: 'string', description: 'what they become ("" removes them)' },
  },
  required: ['old', 'new'],
  additionalProperties: false,
};

/** what edit_notes asks: exact replacements, a line or more added, or the whole new text by the revision read */
export const EDIT_NOTES_SCHEMA = {
  edits: { type: 'array', items: EDIT, description: 'exact replacements, in order' },
  append: { type: 'string', description: 'added at the end, on a line of its own' },
  text: { type: 'string', description: 'the whole new notes — read them first (read_notes) and name the rev you read' },
  rev: { type: 'integer', description: 'with text: the rev read_notes gave' },
} as const;

export const EDIT_NOTES_DESCRIPTION = `Changes the project's notes — at most ${NOTES_MAX} characters, markdown. Give exact replacements (edits), a line or more to add at the end (append), or the whole new text (text). `
  + 'Prefer edits and append: they keep what an editor wrote meanwhile.';

/** the notes as edit_notes leaves them, from the notes as they are — a refusal the model can read */
export function editedNotes(held: INotes, args: Record<string, unknown>): string {
  const edits = Array.isArray(args.edits) ? args.edits as { old?: unknown; new?: unknown }[] : [];
  const append = typeof args.append === 'string' ? args.append.trim() : '';
  const whole = typeof args.text === 'string' ? args.text : null;
  if (whole === null && !edits.length && !append) throw new McpToolError('give edits, append or text');
  if (whole !== null && (edits.length || append)) throw new McpToolError('text replaces the whole notes: give it alone');
  if (whole !== null && args.rev !== undefined && args.rev !== held.rev) {
    throw new McpToolError(`the notes changed since rev ${JSON.stringify(args.rev)} (now ${held.rev}) — read them again`);
  }
  let text = whole ?? held.text;
  for (const [i, edit] of edits.entries()) {
    if (typeof edit?.old !== 'string' || !edit.old || typeof edit.new !== 'string') throw new McpToolError(`edits[${i}]: old and new words`);
    const at = text.indexOf(edit.old);
    if (at < 0) throw new McpToolError(`edits[${i}]: these words are not in the notes — read them again`);
    if (text.indexOf(edit.old, at + 1) >= 0) throw new McpToolError(`edits[${i}]: these words are in the notes more than once — give more of them`);
    text = text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
  }
  if (append) text = text.trim() ? `${text.trimEnd()}\n${append}` : append;
  return text;
}
