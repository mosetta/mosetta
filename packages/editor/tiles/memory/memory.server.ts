import { personalMemoryAccess } from './personalAccess';
// Project documents use the typed Root port. Personal actions retain their separate self-bound client.
import { defineServerSide, DiInject, DiServerAction, ICreateSchema, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import { PERSONAL_MEMORY_TOKEN } from '@mosetta/server-action/core';
import type { IPersonalMemory, ISiteOfCall } from '@mosetta/server-action/core';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { HostProjectMemory, NOTES_MAX } from '@mosetta/content';
import type { IProjectMemoryTarget, IProjectNotesEdit, IManagedProjectNotes, IProjectResource, IProjectJournalEntry, TProjectMemoryResult } from '@mosetta/content';
import { CONVERSATION_ID_RE, CONVERSATION_MAX } from './memoryLogic';
import { addJournalToken, createNotesToken, editNotesToken, keepConversationToken, linkResourceToken, listConversationsToken, listResourcesToken,
  readConversationToken, readJournalToken, readNotesToken, removeConversationToken, takeTaskToken, unlinkResourceToken, writeNotesToken } from './memoryCommon';
import type { IConversationHead, IConversationState, IKeptConversation, IWaitingTask, TKept, TResourceLink } from './memoryCommon';

// Root rechecks the original credential and saved scope; this proxy grants no project permission.
const projectMemoryAccess = ({ caller, request }: IServerActionAccess<{}>): boolean => !!caller && !!ProjectAccess.of(request);
const projectMemoryReadAccess = ({ caller, request }: IServerActionAccess<{}>): boolean => !!caller && (ProjectAccess.of(request)?.any(caller, 'content.read') ?? false);

const linkSchema = (builder: ICreateSchema['builder']) => builder.union([
  builder.object({ kind: builder.literal('github'), fullName: builder.string().min(3).max(200), installationId: builder.number().int().positive() }),
  builder.object({ kind: builder.literal('web'), url: builder.string().min(1).max(2048) }),
]);

// ---- notes: the Root project metadata port ----
const memoryTargetSchema = (builder: ICreateSchema['builder']) => builder.object({
  resourceId: builder.string().min(1).max(512), incarnation: builder.string().min(1).max(512), accessVersion: builder.number().int().positive(),
}).strict();

@DiServerAction(readNotesToken, { description: 'Reads the notes in their saved scope, with an opaque target for later edits', tool: { name: 'read_notes' }, readOnly: true })
class ReadNotesAction extends ServerAction<{}, { notes: IManagedProjectNotes | null }> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  action() {
    return this.memory.readNotes();
  }
}

@DiServerAction(createNotesToken, { description: 'Creates the project notes in an explicitly selected scope', tool: { name: 'create_notes' } })
class CreateNotesAction extends ServerAction<{ scopeId: string; text: string }, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ scopeId: builder.string().min(1).max(200), text: builder.string().max(NOTES_MAX) }).strict();
  }

  action({ input }: IServerActionPayload<{ scopeId: string; text: string }>) {
    return this.memory.createNotes(input);
  }
}

type TWriteProjectNotes = { target: IProjectMemoryTarget | null; scopeId?: string; text: string; rev: number; byAssistant?: boolean };
@DiServerAction(writeNotesToken, { description: 'Replaces the notes at the revision read; a conflict requires reload' })
class WriteNotesAction extends ServerAction<TWriteProjectNotes, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ target: memoryTargetSchema(builder).nullable(), scopeId: builder.string().min(1).max(200).optional(),
      text: builder.string().max(NOTES_MAX), rev: builder.number().int().min(0), byAssistant: builder.boolean().optional() }).strict();
  }

  action({ input }: IServerActionPayload<TWriteProjectNotes>): Promise<TProjectMemoryResult> {
    if (input.target === null) {
      if (!input.scopeId || input.rev !== 0) return Promise.resolve({ ok: false, code: 'INVALID_INPUT', message: 'Creation requires an explicit scope' });
      return this.memory.createNotes({ scopeId: input.scopeId, text: input.text });
    }
    if (input.scopeId !== undefined) return Promise.resolve({ ok: false, code: 'INVALID_INPUT', message: 'Existing notes use their saved scope' });
    return this.memory.saveNotes({ target: input.target, text: input.text, rev: input.rev, byAssistant: input.byAssistant });
  }
}

@DiServerAction(editNotesToken, { description: 'Edits notes at their saved target. Exact substring edits require read; append and full replacement require edit. Replies contain no existing text or length.', tool: { name: 'edit_notes' } })
class ToolEditNotesAction extends ServerAction<IProjectNotesEdit, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ target: memoryTargetSchema(builder), rev: builder.number().int().positive().optional(), text: builder.string().max(NOTES_MAX).optional(),
      append: builder.string().max(NOTES_MAX).optional(), edits: builder.array(builder.object({ old: builder.string().min(1).max(NOTES_MAX), new: builder.string().max(NOTES_MAX) }).strict()).min(1).max(50).optional() }).strict();
  }

  action({ input }: IServerActionPayload<IProjectNotesEdit>) {
    return this.memory.editNotes(input);
  }
}

// ---- conversations: the person's own ----

@DiServerAction(listConversationsToken, { description: 'The person\'s conversations with the assistant on this site, the newest first', readOnly: true })
class ListConversationsAction extends ServerAction<{}, { conversations: readonly IConversationHead[] }> {
  constructor(
    @DiInject(PERSONAL_MEMORY_TOKEN) private readonly memory: IPersonalMemory,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    return this.memory.available && personalMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await this.memory.listConversations() };
  }
}

@DiServerAction(readConversationToken, { description: 'One of the person\'s conversations, as the workbench kept it', readOnly: true })
class ReadConversationAction extends ServerAction<{ id: string }, { conversation: IKeptConversation | null }> {
  constructor(
    @DiInject(PERSONAL_MEMORY_TOKEN) private readonly memory: IPersonalMemory,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string }>) {
    return this.memory.available && personalMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversation: IKeptConversation | null }> {
    return { conversation: await this.memory.readConversation(input.id) };
  }
}

@DiServerAction(keepConversationToken, { description: 'The person\'s conversation kept as the workbench holds it — the oldest go past fifty' })
class KeepConversationAction extends ServerAction<{ id: string; title: string; state: IConversationState }, TKept> {
  constructor(
    @DiInject(PERSONAL_MEMORY_TOKEN) private readonly memory: IPersonalMemory,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string; title: string; state: IConversationState }>) {
    return this.memory.available && personalMemoryAccess(access);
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
    return this.memory.keepConversation(input.id, input.title, input.state);
  }
}

@DiServerAction(removeConversationToken, { description: 'One of the person\'s conversations removed' })
class RemoveConversationAction extends ServerAction<{ id: string }, { conversations: readonly IConversationHead[] }> {
  constructor(
    @DiInject(PERSONAL_MEMORY_TOKEN) private readonly memory: IPersonalMemory,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{ id: string }>) {
    return this.memory.available && personalMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ id: builder.string().regex(CONVERSATION_ID_RE) });
  }

  async action({ input }: IServerActionPayload<{ id: string }>): Promise<{ conversations: readonly IConversationHead[] }> {
    return { conversations: await this.memory.removeConversation(input.id) };
  }
}

// ---- linked resources and journal: Root-bound private project metadata ----
@DiServerAction(listResourcesToken, { description: 'Lists linked resources visible in their saved scopes', tool: { name: 'list_resources' }, readOnly: true })
class ListResourcesAction extends ServerAction<{}, { resources: readonly IProjectResource[] }> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  action() {
    return this.memory.listResources();
  }
}

@DiServerAction(linkResourceToken, { description: 'Links a checked repository or web address in an explicit scope' })
class LinkResourceAction extends ServerAction<{ scopeId: string; link: TResourceLink }, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ scopeId: builder.string().min(1).max(200), link: linkSchema(builder) }).strict();
  }

  action({ input }: IServerActionPayload<{ scopeId: string; link: TResourceLink }>) {
    return this.memory.linkResource(input);
  }
}

@DiServerAction(unlinkResourceToken, { description: 'Unlinks a saved resource with content.delete in its saved scope; authorship grants no access' })
class UnlinkResourceAction extends ServerAction<{ target: IProjectMemoryTarget }, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ target: memoryTargetSchema(builder) }).strict();
  }

  action({ input }: IServerActionPayload<{ target: IProjectMemoryTarget }>) {
    return this.memory.unlinkResource(input);
  }
}

@DiServerAction(readJournalToken, { description: 'Reads visible journal entries, newest first, filtering saved scopes before the limit', tool: { name: 'read_journal' }, readOnly: true })
class ReadJournalAction extends ServerAction<{ limit?: number }, { entries: readonly IProjectJournalEntry[] }> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ limit: builder.number().int().min(1).max(200).optional() }).strict();
  }

  action({ input }: IServerActionPayload<{ limit?: number }>) {
    return this.memory.readJournal(input);
  }
}

type TAddProjectJournal = { scopeId: string; source: 'assistant' | 'editor'; action: string; summary: string };
@DiServerAction(addJournalToken, { description: 'Appends a journal entry in an explicitly selected scope' })
class AddJournalAction extends ServerAction<TAddProjectJournal, TProjectMemoryResult> {
  private readonly memory: HostProjectMemory;

  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(); this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<{}>) {
    return projectMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ scopeId: builder.string().min(1).max(200), source: builder.enum(['assistant', 'editor']), action: builder.string().min(1).max(100), summary: builder.string().min(1).max(2000) }).strict();
  }

  action({ input }: IServerActionPayload<TAddProjectJournal>) {
    return this.memory.addJournal(input);
  }
}

@DiServerAction(takeTaskToken, { description: 'The task left on the site for the assistant of the person who asks, handed over — once' })
class TakeTaskAction extends ServerAction<{}, { task: IWaitingTask | null }> {
  constructor(
    @DiInject(PERSONAL_MEMORY_TOKEN) private readonly memory: IPersonalMemory,
  ) {
    super();
  }

  authorize(access: IServerActionAccess<{}>) {
    // the person's own, in their own workbench: never a service's for them
    return this.memory.available && personalMemoryAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({});
  }

  async action(): Promise<{ task: IWaitingTask | null }> {
    return { task: await this.memory.takeTask() };
  }
}

export default defineServerSide({ services: [
  ReadNotesAction, CreateNotesAction, WriteNotesAction, ToolEditNotesAction,
  ListConversationsAction, ReadConversationAction, KeepConversationAction, RemoveConversationAction,
  ListResourcesAction, LinkResourceAction, UnlinkResourceAction, ReadJournalAction, AddJournalAction, TakeTaskAction,
] });
