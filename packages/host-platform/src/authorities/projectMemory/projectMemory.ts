import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import type { IResourceOwnership, ISqlDatabase } from '@mosetta/tenancy';
import { NOTES_MAX, createProjectMemorySchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type {
  IProjectJournalEntry,
  IProjectMemory,
  IProjectMemoryActor,
  IProjectNotesEdit,
  IProjectResource,
  TProjectMemoryKind,
  TProjectMemoryResult,
  TProjectResourceLink,
} from '@mosetta/content';
import { PROJECT_MEMORY_KINDS, SqlProjectMemoryPrimary, SqlProjectMemoryRepository } from '@mosetta/tenancy';
import type { IProjectMemoryStored } from '@mosetta/tenancy';
import { ProjectMemoryAuthority, ProjectMemoryScopeDenied } from './projectMemoryAuthority';
import {
  MemoryConflict,
  createMemoryEntry,
  deleteMemoryEntry,
  memoryInvalidResult,
  moveMemoryEntry,
  projectMemoryTargetOf,
  saveMemoryEntry,
} from './projectMemoryMutations';
import type { IMemoryMutationServices } from './projectMemoryMutations';

const { inputs: schemas, notes: notesSchema, resource: resourceSchema, journal: journalSchema } = createProjectMemorySchemas(serverSchemaBuilder);

export interface IRootProjectMemoryInput {
  readonly database: ISqlDatabase;
  /** Root-bound actual project INTERNAL database. Never DATABASE_TOKEN or a module SQL transport. */
  readonly repository: SqlProjectMemoryRepository;
  readonly authority: ProjectMemoryAuthority;
  readonly actor: IProjectMemoryActor & { readonly id: string };
  /** Existing checked GitHub provider ownership reader, fixed to the original proof person. */
  readonly repositories: (personId: string) => Promise<readonly { readonly fullName: string; readonly installationId: number }[]>;
}

/** Typed request-local domain executor. Saved primary scope, original pass and private SQL remain in Root. */
export class RootProjectMemory implements IProjectMemory {
  private readonly primary: SqlProjectMemoryPrimary;

  private readonly services: IMemoryMutationServices;

  constructor(private readonly input: IRootProjectMemoryInput) {
    if (input.actor.id !== input.authority.personId) throw new IdentityError('FORBIDDEN');
    this.primary = new SqlProjectMemoryPrimary(input.database);
    this.services = { authority: input.authority, primary: this.primary, repository: input.repository };
  }

  private async readSaved(kind: TProjectMemoryKind, saved: IResourceOwnership): Promise<IProjectMemoryStored | null> {
    const lease = await this.input.authority.read(saved, this.primary);
    lease.checkpoint();
    const result = await this.input.repository.read(saved.resourceId, saved.incarnation, kind, () => this.input.authority.read(saved, this.primary));
    lease.checkpoint();
    await this.input.authority.read(saved, this.primary);
    lease.checkpoint();
    return result;
  }

  async readNotes(): ReturnType<IProjectMemory['readNotes']> {
    const admission = await this.input.authority.validate();
    const saved = await this.primary.lookup(this.input.authority.projectId, PROJECT_MEMORY_KINDS.notes, 'notes/main');
    admission.checkpoint();
    if (!saved) {
      this.input.authority.checkpoint();
      return { notes: null };
    }
    try {
      const held = await this.readSaved('notes', saved);
      if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const notes = notesSchema.parse(held.payload);
      return { notes: { ...notes, rev: held.rev, target: projectMemoryTargetOf(saved), scopeId: saved.scopeId! } };
    } catch (error) {
      if (error instanceof ProjectMemoryScopeDenied) return { notes: null };
      throw error;
    }
  }

  async createNotes(given: Parameters<IProjectMemory['createNotes']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.createNotes.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    return createMemoryEntry(this.services, {
      kind: 'notes',
      lookupKey: 'notes/main',
      scopeId: parsed.data.scopeId,
      command: parsed.data,
      payload: () => ({ text: parsed.data.text.trim(), at: new Date().toISOString(), by: this.input.actor.login }),
    });
  }

  async saveNotes(given: Parameters<IProjectMemory['saveNotes']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.saveNotes.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    const value = parsed.data;
    return saveMemoryEntry(this.services, {
      kind: 'notes',
      target: value.target,
      command: value,
      payload: (held) => {
        if (held.rev !== value.rev) throw new MemoryConflict();
        return { text: value.text.trim(), at: new Date().toISOString(), by: value.byAssistant ? `${this.input.actor.login} (assistant)` : this.input.actor.login };
      },
    });
  }

  async editNotes(given: IProjectNotesEdit): Promise<TProjectMemoryResult> {
    const parsed = schemas.editNotes.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    const value = parsed.data;
    if ((value.text === undefined && value.append === undefined && !value.edits)
      || (value.text !== undefined && (value.append !== undefined || value.edits || value.rev === undefined))) {
      return memoryInvalidResult();
    }
    return saveMemoryEntry(this.services, {
      kind: 'notes',
      target: value.target,
      command: value,
      requireRead: (value.edits?.length ?? 0) > 0,
      payload: (held) => {
        if (value.rev !== undefined && held.rev !== value.rev) throw new MemoryConflict();
        let text = notesSchema.parse(held.payload).text;
        if (value.text !== undefined) text = value.text;
        for (const edit of value.edits ?? []) {
          const at = text.indexOf(edit.old);
          if (at < 0 || text.indexOf(edit.old, at + edit.old.length) >= 0) throw new MemoryConflict();
          text = text.slice(0, at) + edit.new + text.slice(at + edit.old.length);
        }
        if (value.append !== undefined) text += `${text ? '\n' : ''}${value.append}`;
        text = text.trim();
        if (text.length > NOTES_MAX) throw new MemoryConflict();
        return { text, at: new Date().toISOString(), by: `${this.input.actor.login} (assistant)` };
      },
    });
  }

  async listResources(): ReturnType<IProjectMemory['listResources']> {
    await this.input.authority.validate();
    const resources: IProjectResource[] = [];
    for (const saved of await this.primary.list(this.input.authority.projectId, PROJECT_MEMORY_KINDS.resource)) {
      try {
        const held = await this.readSaved('resource', saved);
        if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const value = resourceSchema.parse(held.payload);
        const removable = await this.input.authority.mayDelete(saved);
        await this.input.authority.read(saved, this.primary);
        resources.push({ ...value, id: saved.resourceId, kind: value.link.kind, target: projectMemoryTargetOf(saved), scopeId: saved.scopeId!, removable });
      } catch (error) {
        if (!(error instanceof ProjectMemoryScopeDenied)) throw error;
      }
    }
    this.input.authority.checkpoint();
    return { resources: resources.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id)) };
  }

  async linkResource(given: Parameters<IProjectMemory['linkResource']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.linkResource.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    const link: TProjectResourceLink = parsed.data.link;
    if (link.kind === 'web') {
      const url = new URL(link.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return memoryInvalidResult();
      url.hash = '';
      return this.link({ scopeId: parsed.data.scopeId, link: { kind: 'web', url: url.href }, title: url.hostname, href: url.href });
    }
    const lease = await this.input.authority.createScope(parsed.data.scopeId);
    const owned = await this.input.repositories(this.input.authority.personId);
    lease.checkpoint();
    const repository = owned.find((one) => one.installationId === link.installationId && one.fullName.toLowerCase() === link.fullName.toLowerCase());
    if (!repository) throw new IdentityError('FORBIDDEN');
    return this.link({
      scopeId: parsed.data.scopeId,
      link: { kind: 'github', fullName: repository.fullName, installationId: repository.installationId },
      title: repository.fullName,
      href: `https://github.com/${repository.fullName}`,
    });
  }

  private async link(options: { readonly scopeId: string; readonly link: TProjectResourceLink; readonly title: string; readonly href: string }): Promise<TProjectMemoryResult> {
    const key = `resources/${await ProjectCataloguePolicy.hash(JSON.stringify(options.link))}`;
    return createMemoryEntry(this.services, {
      kind: 'resource',
      lookupKey: key,
      scopeId: options.scopeId,
      command: { link: options.link },
      payload: () => ({ link: options.link, title: options.title, href: options.href, addedBy: this.actor(), addedAt: new Date().toISOString() }),
    });
  }

  unlinkResource(input: Parameters<IProjectMemory['unlinkResource']>[0]): Promise<TProjectMemoryResult> {
    return this.delete({ kind: 'resource', target: input.target });
  }

  async readJournal(given: Parameters<IProjectMemory['readJournal']>[0]): ReturnType<IProjectMemory['readJournal']> {
    const input = schemas.readJournal.parse(given);
    await this.input.authority.validate();
    const entries: IProjectJournalEntry[] = [];
    for (const saved of await this.primary.list(this.input.authority.projectId, PROJECT_MEMORY_KINDS.journal)) {
      try {
        const held = await this.readSaved('journal', saved);
        if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
        entries.push({ ...journalSchema.parse(held.payload), target: projectMemoryTargetOf(saved), scopeId: saved.scopeId! });
      } catch (error) {
        if (!(error instanceof ProjectMemoryScopeDenied)) throw error;
      }
    }
    this.input.authority.checkpoint();
    return { entries: entries.sort((a, b) => b.at.localeCompare(a.at) || a.target.resourceId.localeCompare(b.target.resourceId)).slice(0, input.limit ?? 50) };
  }

  async addJournal(given: Parameters<IProjectMemory['addJournal']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.addJournal.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    return createMemoryEntry(this.services, {
      kind: 'journal',
      lookupKey: `journal/${crypto.randomUUID()}`,
      scopeId: parsed.data.scopeId,
      command: parsed.data,
      payload: () => ({ at: new Date().toISOString(), by: this.actor(), source: parsed.data.source, action: parsed.data.action, summary: parsed.data.summary }),
    });
  }

  async move(given: Parameters<IProjectMemory['move']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.move.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    return moveMemoryEntry(this.services, { kind: parsed.data.kind, target: parsed.data.target, scopeId: parsed.data.scopeId, command: parsed.data });
  }

  async delete(given: Parameters<IProjectMemory['delete']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.delete.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    return deleteMemoryEntry(this.services, { kind: parsed.data.kind, target: parsed.data.target, command: parsed.data });
  }

  private actor(): IProjectMemoryActor {
    return { via: this.input.actor.via, login: this.input.actor.login };
  }
}
