// Schema, row types, and notes-editing helpers for `DevProjectMemory`.
import { createProjectMemorySchemas } from '@mosetta/content';
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';

export const memorySchemas = createProjectMemorySchemas(serverSchemaBuilder);
export type TDevProjectMemoryCommand = ReturnType<typeof memorySchemas.command.parse>;
export const parseDevProjectMemoryCommand = (value: unknown): TDevProjectMemoryCommand => memorySchemas.command.parse(value);

export interface IMemoryRow {
  resource_id: string;
  incarnation: string;
  access_version: number;
  kind: TProjectMemoryKind;
  lookup_key: string;
  scope_id: string;
  state: 'live' | 'tombstone';
  rev: number;
  body: string;
}

export interface IMemoryState {
  root: string;
  active: string | null;
}

export interface IMemoryPlan {
  readonly row: IMemoryRow;
  readonly expected: IMemoryRow | null;
  readonly result: TProjectMemoryResult;
}

export const MEMORY_ACTOR = { via: 'local', login: 'Developer' };

export const memoryTargetOf = (row: IMemoryRow): IProjectMemoryTarget => ({
  resourceId: row.resource_id,
  incarnation: row.incarnation,
  accessVersion: row.access_version,
});

export const memoryConflict = (): TProjectMemoryResult => ({
  ok: false,
  code: 'CONFLICT',
  message: 'The document changed. Reload before trying again.',
});

export const memoryInvalid = (): TProjectMemoryResult => ({
  ok: false,
  code: 'INVALID_INPUT',
  message: 'The request is not valid for this local project.',
});

type TEditNotesCommand = Extract<TDevProjectMemoryCommand, { action: 'editNotes' }>;

function applyEditNotesPatch(
  input: TEditNotesCommand['input'],
  currentText: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly result: TProjectMemoryResult } {
  const missingPatch = input.text === undefined && input.append === undefined && !input.edits;
  const conflictingFullText = input.text !== undefined && (input.append !== undefined || input.edits || input.rev === undefined);
  if (missingPatch || conflictingFullText) return { ok: false, result: memoryInvalid() };
  let text = input.text !== undefined ? input.text : currentText;
  for (const edit of input.edits ?? []) {
    const index = text.indexOf(edit.old);
    if (index < 0 || text.indexOf(edit.old, index + edit.old.length) >= 0) {
      return { ok: false, result: memoryConflict() };
    }
    text = text.slice(0, index) + edit.new + text.slice(index + edit.old.length);
  }
  if (input.append !== undefined) text += `${text ? '\n' : ''}${input.append}`;
  return { ok: true, text };
}

export function applyNotesEdits(
  command: Extract<TDevProjectMemoryCommand, { action: 'saveNotes' | 'editNotes' }>,
  held: IMemoryRow,
  at: string,
): { readonly ok: true; readonly body: string } | { readonly ok: false; readonly result: TProjectMemoryResult } {
  if (command.input.rev !== undefined && command.input.rev !== held.rev) {
    return { ok: false, result: memoryConflict() };
  }
  const old = memorySchemas.notes.parse(JSON.parse(held.body));
  let nextText: string;
  if (command.action === 'saveNotes') {
    nextText = command.input.text;
  } else {
    const patched = applyEditNotesPatch(command.input, old.text);
    if (!patched.ok) return patched;
    nextText = patched.text;
  }
  nextText = nextText.trim();
  if (nextText.length > 8000) return { ok: false, result: memoryConflict() };
  const by = command.action === 'editNotes' || command.input.byAssistant
    ? `${MEMORY_ACTOR.login} (assistant)`
    : MEMORY_ACTOR.login;
  return { ok: true, body: JSON.stringify({ text: nextText, at, by }) };
}
