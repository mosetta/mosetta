import { createProjectMemorySchemas } from '@mosetta/content';
import type { IProjectMemoryTarget, TProjectMemoryKind, TProjectMemoryResult } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';

export const memorySchemas = createProjectMemorySchemas(serverSchemaBuilder);

export type TDevProjectMemoryCommand = ReturnType<typeof memorySchemas.command.parse>;
export type TEditNotesInput = Extract<TDevProjectMemoryCommand, { action: 'editNotes' }>['input'];
export type TNotesUpdateCommand = Extract<TDevProjectMemoryCommand, { action: 'saveNotes' | 'editNotes' }>;
export type TLinkResourceInput = Extract<TDevProjectMemoryCommand, { action: 'linkResource' }>['input'];
export type TMemoryReadCommand = Extract<TDevProjectMemoryCommand, { action: 'readHomeMemory' | 'readNotes' | 'listResources' | 'readJournal' }>;
export type TMemoryMutationCommand = Exclude<TDevProjectMemoryCommand, TMemoryReadCommand>;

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

export interface IMemoryPlan {
  readonly row: IMemoryRow;
  readonly expected: IMemoryRow | null;
  readonly result: TProjectMemoryResult;
}

export const LOCAL_MEMORY_ACTOR = { via: 'local', login: 'Developer' };
const NOTES_MAX_CHARS = 8000;

export const parseDevProjectMemoryCommand = (value: unknown): TDevProjectMemoryCommand => memorySchemas.command.parse(value);

export const memoryTargetOf = (row: IMemoryRow): IProjectMemoryTarget => ({
  resourceId: row.resource_id,
  incarnation: row.incarnation,
  accessVersion: row.access_version,
});

export const memoryConflictResult = (): TProjectMemoryResult => ({
  ok: false,
  code: 'CONFLICT',
  message: 'The document changed. Reload before trying again.',
});

export const memoryInvalidResult = (): TProjectMemoryResult => ({
  ok: false,
  code: 'INVALID_INPUT',
  message: 'The request is not valid for this local project.',
});

function applyNotesEdits(initial: string, input: TEditNotesInput): { readonly ok: true; readonly text: string } | TProjectMemoryResult {
  const hasAny = input.text !== undefined || input.append !== undefined || Boolean(input.edits);
  const badTextCombo = input.text !== undefined && (input.append !== undefined || Boolean(input.edits) || input.rev === undefined);
  if (!hasAny || badTextCombo) return memoryInvalidResult();
  let text = input.text !== undefined ? input.text : initial;
  for (const edit of input.edits ?? []) {
    const index = text.indexOf(edit.old);
    if (index < 0 || text.indexOf(edit.old, index + edit.old.length) >= 0) return memoryConflictResult();
    text = text.slice(0, index) + edit.new + text.slice(index + edit.old.length);
  }
  if (input.append !== undefined) text += `${text ? '\n' : ''}${input.append}`;
  return { ok: true, text };
}

export function applyNotesUpdate(command: TNotesUpdateCommand, held: IMemoryRow, at: string): IMemoryPlan | TProjectMemoryResult {
  if (command.input.rev !== undefined && command.input.rev !== held.rev) return memoryConflictResult();
  const previous = memorySchemas.notes.parse(JSON.parse(held.body));
  let text: string;
  if (command.action === 'saveNotes') {
    text = command.input.text;
  } else {
    const edited = applyNotesEdits(previous.text, command.input);
    if (!('text' in edited)) return edited;
    text = edited.text;
  }
  text = text.trim();
  if (text.length > NOTES_MAX_CHARS) return memoryConflictResult();
  const by = command.action === 'editNotes' || command.input.byAssistant
    ? `${LOCAL_MEMORY_ACTOR.login} (assistant)`
    : LOCAL_MEMORY_ACTOR.login;
  const row: IMemoryRow = { ...held, rev: held.rev + 1, body: JSON.stringify({ text, at, by }) };
  return { row, expected: held, result: { ok: true, target: memoryTargetOf(row), rev: row.rev } };
}

export function buildWebResourceBody(input: TLinkResourceInput, at: string): Record<string, unknown> | null {
  // GitHub access requires the checked provider reader; an installation ID is never proof.
  if (input.link.kind !== 'web') return null;
  const url = new URL(input.link.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return {
    link: { kind: 'web', url: url.href },
    title: url.hostname,
    href: url.href,
    addedBy: LOCAL_MEMORY_ACTOR,
    addedAt: at,
  };
}
