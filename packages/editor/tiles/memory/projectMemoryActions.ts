// Server actions for Root-bound shared project memory (notes, linked resources, and journal).
import { DiInject, DiServerAction, ICreateSchema, ServerAction, SITE_TOKEN } from '@mosetta/server-action/server';
import type { ISiteOfCall } from '@mosetta/server-action/core';
import { ProjectAccess } from '@mosetta/server-action/access';
import type { IServerActionAccess, IServerActionPayload } from '@mosetta/server-action/server';
import { HostProjectMemory, NOTES_MAX } from '@mosetta/content';
import type { IManagedProjectNotes, IProjectHomeMemory, IProjectJournalEntry, IProjectMemoryTarget, IProjectNotesEdit, IProjectResource, TProjectMemoryResult } from '@mosetta/content';
import {
  addJournalToken,
  createNotesToken,
  editNotesToken,
  linkResourceToken,
  listResourcesToken,
  readHomeMemoryToken,
  readJournalToken,
  readNotesToken,
  unlinkResourceToken,
  writeNotesToken,
} from './memoryCommon';
import type { TResourceLink } from './memoryCommon';

// Root rechecks the original credential and saved scope; this proxy grants no project permission.
const projectMemoryAccess = ({ caller, request }: IServerActionAccess<unknown>): boolean => !!caller && !!ProjectAccess.of(request);
const projectMemoryReadAccess = ({ caller, request }: IServerActionAccess<unknown>): boolean => !!caller && (ProjectAccess.of(request)?.any(caller, 'content.read') ?? false);

const linkSchema = (builder: ICreateSchema['builder']) => builder.union([
  builder.object({ kind: builder.literal('github'), fullName: builder.string().min(3).max(200), installationId: builder.number().int().positive() }),
  builder.object({ kind: builder.literal('web'), url: builder.string().min(1).max(2048) }),
]);

const memoryTargetSchema = (builder: ICreateSchema['builder']) => builder.object({
  resourceId: builder.string().min(1).max(512), incarnation: builder.string().min(1).max(512), accessVersion: builder.number().int().positive(),
}).strict();

abstract class ProjectMemoryAction<TInput, TOutput> extends ServerAction<TInput, TOutput> {
  protected readonly memory: HostProjectMemory;

  constructor(site: ISiteOfCall) {
    super();
    this.memory = new HostProjectMemory(site);
  }

  authorize(access: IServerActionAccess<TInput>): boolean {
    return projectMemoryAccess(access);
  }
}

/** @action-case editor.memory.project.read-home-memory [auth,validation,happy,error] — Read notes, linked resources, and recent journal for Workbench Home in one request */
@DiServerAction(readHomeMemoryToken, { description: 'Reads notes, linked resources, and recent journal entries in their saved scopes in one request', readOnly: true, capabilities: ['host.outbound'] })
class ReadHomeMemoryAction extends ProjectMemoryAction<{ journalLimit?: number }, IProjectHomeMemory> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  override authorize(access: IServerActionAccess<{ journalLimit?: number }>): boolean {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ journalLimit: builder.number().int().min(1).max(200).optional() }).strict();
  }

  action({ input }: IServerActionPayload<{ journalLimit?: number }>) {
    return this.memory.readHomeMemory(input);
  }
}

/** @action-case editor.memory.project.read-notes [auth,validation,happy,error] — Read project notes in their saved scope */
@DiServerAction(readNotesToken, { description: 'Reads the notes in their saved scope, with an opaque target for later edits', tool: { name: 'read_notes' }, readOnly: true, capabilities: ['host.outbound'] })
class ReadNotesAction extends ProjectMemoryAction<{}, { notes: IManagedProjectNotes | null }> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  override authorize(access: IServerActionAccess<{}>): boolean {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  action() {
    return this.memory.readNotes();
  }
}

/** @action-case editor.memory.project.create-notes [auth,validation,happy,error] — Create project notes in an explicit scope */
@DiServerAction(createNotesToken, { description: 'Creates the project notes in an explicitly selected scope', tool: { name: 'create_notes' }, capabilities: ['host.outbound'] })
class CreateNotesAction extends ProjectMemoryAction<{ scopeId: string; text: string }, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ scopeId: builder.string().min(1).max(200), text: builder.string().max(NOTES_MAX) }).strict();
  }

  action({ input }: IServerActionPayload<{ scopeId: string; text: string }>) {
    return this.memory.createNotes(input);
  }
}

type TWriteProjectNotes = { target: IProjectMemoryTarget | null; scopeId?: string; text: string; rev: number; byAssistant?: boolean };

/** @action-case editor.memory.project.write-notes [auth,validation,happy,error] — Create or replace project notes with revision check */
@DiServerAction(writeNotesToken, { description: 'Replaces the notes at the revision read; a conflict requires reload', capabilities: ['host.outbound'] })
class WriteNotesAction extends ProjectMemoryAction<TWriteProjectNotes, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      target: memoryTargetSchema(builder).nullable(),
      scopeId: builder.string().min(1).max(200).optional(),
      text: builder.string().max(NOTES_MAX),
      rev: builder.number().int().min(0),
      byAssistant: builder.boolean().optional(),
    }).strict();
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

/** @action-case editor.memory.project.edit-notes [auth,validation,happy,error] — Edit project notes via substring, append, or replacement */
@DiServerAction(editNotesToken, { description: 'Edits notes at their saved target. Exact substring edits require read; append and full replacement require edit. Replies contain no existing text or length.', tool: { name: 'edit_notes' }, capabilities: ['host.outbound'] })
class ToolEditNotesAction extends ProjectMemoryAction<IProjectNotesEdit, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      target: memoryTargetSchema(builder),
      rev: builder.number().int().positive().optional(),
      text: builder.string().max(NOTES_MAX).optional(),
      append: builder.string().max(NOTES_MAX).optional(),
      edits: builder.array(builder.object({ old: builder.string().min(1).max(NOTES_MAX), new: builder.string().max(NOTES_MAX) }).strict()).min(1).max(50).optional(),
    }).strict();
  }

  action({ input }: IServerActionPayload<IProjectNotesEdit>) {
    return this.memory.editNotes(input);
  }
}

/** @action-case editor.memory.project.list-resources [auth,validation,happy,error] — List linked project resources visible to caller */
@DiServerAction(listResourcesToken, { description: 'Lists linked resources visible in their saved scopes', tool: { name: 'list_resources' }, readOnly: true, capabilities: ['host.outbound'] })
class ListResourcesAction extends ProjectMemoryAction<{}, { resources: readonly IProjectResource[] }> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  override authorize(access: IServerActionAccess<{}>): boolean {
    return projectMemoryReadAccess(access);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({}).strict();
  }

  action() {
    return this.memory.listResources();
  }
}

/** @action-case editor.memory.project.link-resource [auth,validation,happy,error] — Link a repository or web resource in an explicit scope */
@DiServerAction(linkResourceToken, { description: 'Links a checked repository or web address in an explicit scope', capabilities: ['host.outbound'] })
class LinkResourceAction extends ProjectMemoryAction<{ scopeId: string; link: TResourceLink }, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ scopeId: builder.string().min(1).max(200), link: linkSchema(builder) }).strict();
  }

  action({ input }: IServerActionPayload<{ scopeId: string; link: TResourceLink }>) {
    return this.memory.linkResource(input);
  }
}

/** @action-case editor.memory.project.unlink-resource [auth,validation,happy,error] — Unlink a saved project resource by target */
@DiServerAction(unlinkResourceToken, { description: 'Unlinks a saved resource with content.delete in its saved scope; authorship grants no access', capabilities: ['host.outbound'] })
class UnlinkResourceAction extends ProjectMemoryAction<{ target: IProjectMemoryTarget }, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({ target: memoryTargetSchema(builder) }).strict();
  }

  action({ input }: IServerActionPayload<{ target: IProjectMemoryTarget }>) {
    return this.memory.unlinkResource(input);
  }
}

/** @action-case editor.memory.project.read-journal [auth,validation,happy,error] — Read visible project journal entries newest first */
@DiServerAction(readJournalToken, { description: 'Reads visible journal entries, newest first, filtering saved scopes before the limit', tool: { name: 'read_journal' }, readOnly: true, capabilities: ['host.outbound'] })
class ReadJournalAction extends ProjectMemoryAction<{ limit?: number }, { entries: readonly IProjectJournalEntry[] }> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  override authorize(access: IServerActionAccess<{ limit?: number }>): boolean {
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

/** @action-case editor.memory.project.add-journal [auth,validation,happy,error] — Append a project journal entry in an explicit scope */
@DiServerAction(addJournalToken, { description: 'Appends a journal entry in an explicitly selected scope', capabilities: ['host.outbound'] })
class AddJournalAction extends ProjectMemoryAction<TAddProjectJournal, TProjectMemoryResult> {
  constructor(@DiInject(SITE_TOKEN) site: ISiteOfCall) {
    super(site);
  }

  createSchema({ builder }: ICreateSchema) {
    return builder.object({
      scopeId: builder.string().min(1).max(200),
      source: builder.enum(['assistant', 'editor']),
      action: builder.string().min(1).max(100),
      summary: builder.string().min(1).max(2000),
    }).strict();
  }

  action({ input }: IServerActionPayload<TAddProjectJournal>) {
    return this.memory.addJournal(input);
  }
}

export const PROJECT_MEMORY_ACTIONS = [
  ReadNotesAction,
  CreateNotesAction,
  WriteNotesAction,
  ToolEditNotesAction,
  ListResourcesAction,
  LinkResourceAction,
  UnlinkResourceAction,
  ReadJournalAction,
  AddJournalAction,
  ReadHomeMemoryAction,
] as const;
