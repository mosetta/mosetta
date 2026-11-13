// A SITE'S MEMORY as the editor's own server code (ADR-0088): its notes and each person's
// conversations in the site's content, what it links from outside and its journal in its own
// database. Every action is an editor's of the site — the workbench's, the assistant's as the person,
// any program's with the person's key. The words are in memoryLogic.ts.
import {
  DATABASE_TOKEN,
  defineServerSide,
  DiInject,
  DiServerAction,
  ICreateSchema,
  ServerAction,
} from '@mosetta/server-action/server';
import { CALLER_TOKEN } from '@mosetta/server-action/core';
import type { ICaller } from '@mosetta/server-action/core';
import type { IDatabase, IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { CONTENT_TRANSPORT_TOKEN, DevContentTransport } from '@mosetta/content';
import type { IContentTransport } from '@mosetta/content';
import {
  conversationOf, conversationsOf, CONVERSATION_ID_RE, CONVERSATION_MAX, editedNotes, keepConversation, NOTES_MAX, readNotes, removeConversation, SiteMemory, takeTask, writeNotes,
} from './memoryLogic';
import type { INotesEdit } from './memoryLogic';
import {
  addJournalToken, editNotesToken, importMemoryToken, keepConversationToken, linkResourceToken, listConversationsToken, listResourcesToken,
  readConversationToken, readJournalToken, readNotesToken, removeConversationToken, takeTaskToken, unlinkResourceToken, writeNotesToken,
} from './memoryCommon';
import type {
  IConversationHead, IConversationState, IJournalEntry, IKeptConversation, IMemoryImport, INotes, IPersonRef, IResource, IWaitingTask,
  TKept, TNotesEdited, TNotesWrite, TResourceLink, TResourcesChange,
} from './memoryCommon';

/** an editor of the site, as the host vouches for them */
const editorOf = (caller: ICaller | null): IPersonRef | null => (
  Array.isArray(caller?.roles) && (caller.roles as unknown[]).includes('editor') && typeof caller.via === 'string' && typeof caller.login === 'string' && caller.login
    ? { via: caller.via, login: caller.login }
    : null);

const editorsOnly = ({ caller }: { readonly caller: ICaller | null }): boolean => editorOf(caller) !== null;

/** who asks, for sure — every action here was authorized for an editor */
const asked = (caller: ICaller | null): IPersonRef => {
  const person = editorOf(caller);
  if (!person) throw new Error('only an editor of the site');
  return person;
};

/** the site's content as JSON documents */
const documentsOf = (transport: IContentTransport) => ({
  read: (path: string) => transport.read(path),
  write: (path: string, json: unknown) => transport.write(path, json),
  delete: (path: string) => transport.delete(path),
});

const linkSchema = (builder: ICreateSchema['builder']) => builder.union([
  builder.object({ kind: builder.literal('github'), fullName: builder.string().min(3).max(200), installationId: builder.number().int().positive() }),
  builder.object({ kind: builder.literal('web'), url: builder.string().min(1).max(2048) }),
]);

const personSchema = (builder: ICreateSchema['builder']) => builder.object({ via: builder.string().min(1).max(40), login: builder.string().min(1).max(100) });

// ---- notes ----

@DiServerAction(readNotesToken, {
  description: 'The site\'s notes as they are now — its memory across conversations: what it is and for whom, its tone and look, what was decided and why',
  tool: { name: 'read_notes' },
  readOnly: true,
})
class ReadNotesAction extends ServerAction<{}, { notes: INotes }> {
  constructor(@DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ notes: INotes }> {
    return { notes: await readNotes(documentsOf(this.transport)) };
  }
}

@DiServerAction(writeNotesToken, { description: 'The site\'s notes written over the revision read — refused when somebody wrote them meanwhile' })
class WriteNotesAction extends ServerAction<{ text: string; rev: number; byAssistant?: boolean }, TNotesWrite> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ text: string; rev: number; byAssistant?: boolean }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ text: builder.string().max(NOTES_MAX * 2), rev: builder.number().int().min(0), byAssistant: builder.boolean().optional() });
  }

  async action({ input }: IServerActionPayload<{ text: string; rev: number; byAssistant?: boolean }>): Promise<TNotesWrite> {
    const person = asked(this.caller);
    return writeNotes(documentsOf(this.transport), input.text, input.byAssistant ? `${person.login} (assistant)` : person.login, input.rev);
  }
}

@DiServerAction(editNotesToken, {
  description: `Changes the site's notes — at most ${NOTES_MAX} characters, markdown. Give exact replacements (edits), a line or more to add at the end (append), or the whole new text (text, with the rev read_notes gave). Prefer edits and append: they keep what an editor wrote meanwhile. Keep the notes short and true — what the site is and for whom, what was decided and why; never words copied from pages or code.`,
  tool: { name: 'edit_notes' },
})
class ToolEditNotesAction extends ServerAction<INotesEdit, TNotesEdited> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<INotesEdit>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      edits: builder.array(builder.object({
        old: builder.string().min(1).max(NOTES_MAX).describe('the exact words to replace — found once in the notes'),
        new: builder.string().max(NOTES_MAX).describe('what they become ("" removes them)'),
      })).max(50).optional().describe('exact replacements, in order'),
      append: builder.string().max(NOTES_MAX).optional().describe('added at the end, on a line of its own'),
      text: builder.string().max(NOTES_MAX * 2).optional().describe('the whole new notes — read them first and name the rev you read'),
      rev: builder.number().int().min(0).optional().describe('with text: the rev read_notes gave'),
    });
  }

  async action({ input }: IServerActionPayload<INotesEdit>): Promise<TNotesEdited> {
    const person = asked(this.caller);
    const documents = documentsOf(this.transport);
    const held = await readNotes(documents);
    const edited = editedNotes(held, input);
    if ('refused' in edited) return { ok: false, code: 'BAD_EDIT', message: edited.refused };
    const written = await writeNotes(documents, edited.text, `${person.login} (assistant)`, held.rev);
    return written.ok
      ? { ok: true, rev: written.notes.rev, length: written.notes.text.length, max: NOTES_MAX }
      : { ok: false, code: written.code, message: written.message };
  }
}

// ---- conversations: the person's own ----

@DiServerAction(listConversationsToken, { description: 'The person\'s conversations with the assistant on this site, the newest first', readOnly: true })
class ListConversationsAction extends ServerAction<{}, { conversations: readonly IConversationHead[] }> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await conversationsOf(documentsOf(this.transport), asked(this.caller)) };
  }
}

@DiServerAction(readConversationToken, { description: 'One of the person\'s conversations, as the workbench kept it', readOnly: true })
class ReadConversationAction extends ServerAction<{ id: string }, { conversation: IKeptConversation | null }> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversation: IKeptConversation | null }> {
    return { conversation: await conversationOf(documentsOf(this.transport), asked(this.caller), input.id) };
  }
}

@DiServerAction(keepConversationToken, { description: 'The person\'s conversation kept as the workbench holds it — the oldest go past fifty' })
class KeepConversationAction extends ServerAction<{ id: string; title: string; state: IConversationState }, TKept> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string; title: string; state: IConversationState }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      id: builder.string().regex(CONVERSATION_ID_RE),
      title: builder.string().max(1000),
      state: builder.object({ items: builder.array(builder.unknown()).max(10_000), history: builder.array(builder.unknown()).max(10_000) }).passthrough(),
    });
  }

  async action({ input }: IServerActionPayload<{ id: string; title: string; state: IConversationState }>): Promise<TKept> {
    if (JSON.stringify(input.state).length > CONVERSATION_MAX) return { ok: false, code: 'TOO_LARGE', message: 'the conversation is too long to keep — start a new one' };
    return keepConversation(documentsOf(this.transport), asked(this.caller), input.id, input.title, input.state);
  }
}

@DiServerAction(removeConversationToken, { description: 'One of the person\'s conversations removed' })
class RemoveConversationAction extends ServerAction<{ id: string }, { conversations: readonly IConversationHead[] }> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await removeConversation(documentsOf(this.transport), asked(this.caller), input.id) };
  }
}

// ---- what the site links from outside, and its journal: its own database ----

@DiServerAction(listResourcesToken, {
  description: 'What the site links from outside: the repository its code came from, the address of the site it moved away from. Look here before guessing how the original did something.',
  tool: { name: 'list_resources' },
  readOnly: true,
})
class ListResourcesAction extends ServerAction<{}, { resources: readonly IResource[] }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ resources: readonly IResource[] }> {
    return { resources: await new SiteMemory(this.db, documentsOf(this.transport)).resources(asked(this.caller)) };
  }
}

@DiServerAction(linkResourceToken, { description: 'Links a repository or a site\'s address to this site — the person who links a repository reads it through their own installation' })
class LinkResourceAction extends ServerAction<TResourceLink, TResourcesChange> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<TResourceLink>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return linkSchema(builder);
  }

  async action({ input }: IServerActionPayload<TResourceLink>): Promise<TResourcesChange> {
    return new SiteMemory(this.db, documentsOf(this.transport)).link(asked(this.caller), input);
  }
}

@DiServerAction(unlinkResourceToken, { description: 'Unlinks what the person linked to this site' })
class UnlinkResourceAction extends ServerAction<{ id: string }, TResourcesChange> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().min(1).max(2100) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<TResourcesChange> {
    return new SiteMemory(this.db, documentsOf(this.transport)).unlink(asked(this.caller), input.id);
  }
}

@DiServerAction(readJournalToken, {
  description: 'What was changed on the site and when — pages published, pages and prefabs made, its blocks released — newest first. Use it to answer what changed lately; the notes say why.',
  tool: { name: 'read_journal' },
  readOnly: true,
})
class ReadJournalAction extends ServerAction<{ limit?: number }, { entries: readonly IJournalEntry[] }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ limit?: number }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ limit: builder.number().int().min(1).max(200).optional() });
  }

  async action({ input }: IServerActionPayload<{ limit?: number }>): Promise<{ entries: readonly IJournalEntry[] }> {
    return { entries: await new SiteMemory(this.db, documentsOf(this.transport)).journal(input.limit ?? 50) };
  }
}

@DiServerAction(addJournalToken, { description: 'A change of the site written down in its journal, as the person who made it' })
class AddJournalAction extends ServerAction<{ source: IJournalEntry['source']; action: string; summary: string }, { ok: boolean }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ source: IJournalEntry['source']; action: string; summary: string }>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ source: builder.enum(['assistant', 'editor']), action: builder.string().min(1).max(80), summary: builder.string().min(1).max(500) });
  }

  async action({ input }: IServerActionPayload<{ source: IJournalEntry['source']; action: string; summary: string }>): Promise<{ ok: boolean }> {
    await new SiteMemory(this.db, documentsOf(this.transport)).write({ at: new Date().toISOString(), by: asked(this.caller), ...input });
    return { ok: true };
  }
}

@DiServerAction(takeTaskToken, { description: 'The task left on the site for the assistant of the person who asks, handed over — once' })
class TakeTaskAction extends ServerAction<{}, { task: IWaitingTask | null }> {
  constructor(
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
    @DiInject(CALLER_TOKEN) private readonly caller: ICaller | null,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    // the person's own, in their own workbench: never a service's for them
    return editorsOnly(access) && access.caller?.service === undefined;
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ task: IWaitingTask | null }> {
    return { task: await takeTask(documentsOf(this.transport), asked(this.caller)) };
  }
}

@DiServerAction(importMemoryToken, { description: 'What the site linked and its journal, carried in from where the platform kept them before — again changes nothing' })
class ImportMemoryAction extends ServerAction<IMemoryImport, { resources: number; journal: number }> {
  constructor(
    @DiInject(DATABASE_TOKEN) private readonly db: IDatabase,
    @DiInject(CONTENT_TRANSPORT_TOKEN) private readonly transport: IContentTransport,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<IMemoryImport>) {
    return editorsOnly(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      resources: builder.array(builder.object({ link: linkSchema(builder), title: builder.string().max(200), addedBy: personSchema(builder), addedAt: builder.string().max(40) })).max(500),
      journal: builder.array(builder.object({
        at: builder.string().max(40), by: personSchema(builder), source: builder.enum(['assistant', 'editor']), action: builder.string().max(80), summary: builder.string().max(500),
      })).max(5000),
    });
  }

  async action({ input }: IServerActionPayload<IMemoryImport>): Promise<{ resources: number; journal: number }> {
    return new SiteMemory(this.db, documentsOf(this.transport)).import(input);
  }
}

export default defineServerSide({
  services: [
    DevContentTransport,
    ReadNotesAction, WriteNotesAction, ToolEditNotesAction,
    ListConversationsAction, ReadConversationAction, KeepConversationAction, RemoveConversationAction,
    ListResourcesAction, LinkResourceAction, UnlinkResourceAction,
    ReadJournalAction, AddJournalAction, TakeTaskAction, ImportMemoryAction,
  ],
});
