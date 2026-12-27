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
import { ProjectMemoryAuthority } from './projectMemoryAuthority';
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

  private async readDocumentsBatch(
    confirmed: readonly { readonly ownership: IResourceOwnership; readonly kind: TProjectMemoryKind }[],
    lease: { readonly deadlineMs: number; checkpoint(): void },
  ): Promise<ReadonlyMap<string, IProjectMemoryStored>> {
    if (confirmed.length === 0) return new Map();
    const guard = () => Promise.resolve(lease);
    if (typeof this.input.repository.readBatch === 'function') {
      return this.input.repository.readBatch(
        confirmed.map((one) => ({ resourceId: one.ownership.resourceId, incarnation: one.ownership.incarnation, kind: one.kind })),
        guard,
      );
    }
    const out = new Map<string, IProjectMemoryStored>();
    const results = await Promise.all(
      confirmed.map((one) => this.input.repository.read(one.ownership.resourceId, one.ownership.incarnation, one.kind, guard)),
    );
    for (let i = 0; i < confirmed.length; i += 1) {
      const stored = results[i];
      if (stored) out.set(confirmed[i].ownership.resourceId, stored);
    }
    return out;
  }

  private async readAuthorizedBatch(
    entries: readonly { readonly ownership: IResourceOwnership; readonly kind: TProjectMemoryKind }[],
  ): Promise<{
    readonly docs: ReadonlyMap<string, IProjectMemoryStored>;
    readonly allowed: ReadonlySet<string>;
    readonly canDelete: (scopeId: string) => boolean;
  }> {
    const batch = await this.input.authority.authorizeReadBatch(entries.map((one) => one.ownership), this.primary);
    const confirmed = entries.filter((one) => batch.allowed.has(one.ownership.resourceId));
    const docs = await this.readDocumentsBatch(confirmed, batch.lease);
    batch.lease.checkpoint();
    return { docs, allowed: batch.allowed, canDelete: batch.canDelete };
  }

  private parseResource(saved: IResourceOwnership, held: IProjectMemoryStored | undefined, canDelete: (scopeId: string) => boolean): IProjectResource {
    if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const value = resourceSchema.parse(held.payload);
    return {
      ...value,
      id: saved.resourceId,
      kind: value.link.kind,
      target: projectMemoryTargetOf(saved),
      scopeId: saved.scopeId!,
      removable: canDelete(saved.scopeId!),
    };
  }

  private parseJournal(saved: IResourceOwnership, held: IProjectMemoryStored | undefined): IProjectJournalEntry {
    if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
    return { ...journalSchema.parse(held.payload), target: projectMemoryTargetOf(saved), scopeId: saved.scopeId! };
  }

  async readHomeMemory(given: Parameters<IProjectMemory['readHomeMemory']>[0]): ReturnType<IProjectMemory['readHomeMemory']> {
    const input = schemas.readHomeMemory.parse(given);
    const saved = await this.primary.listKinds(this.input.authority.projectId, [
      PROJECT_MEMORY_KINDS.notes,
      PROJECT_MEMORY_KINDS.resource,
      PROJECT_MEMORY_KINDS.journal,
    ]);
    const notesRow = saved.find((one) => one.kind === PROJECT_MEMORY_KINDS.notes && one.lookupKey === 'notes/main') ?? null;
    const resourceRows = saved.filter((one) => one.kind === PROJECT_MEMORY_KINDS.resource);
    const journalRows = saved.filter((one) => one.kind === PROJECT_MEMORY_KINDS.journal);
    const entries = [
      ...(notesRow ? [{ ownership: notesRow, kind: 'notes' as const }] : []),
      ...resourceRows.map((ownership) => ({ ownership, kind: 'resource' as const })),
      ...journalRows.map((ownership) => ({ ownership, kind: 'journal' as const })),
    ];
    const { docs, allowed, canDelete } = await this.readAuthorizedBatch(entries);
    let notes: Awaited<ReturnType<IProjectMemory['readNotes']>>['notes'] = null;
    if (notesRow && allowed.has(notesRow.resourceId)) {
      const held = docs.get(notesRow.resourceId);
      if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
      notes = { ...notesSchema.parse(held.payload), rev: held.rev, target: projectMemoryTargetOf(notesRow), scopeId: notesRow.scopeId! };
    }
    const resources = resourceRows
      .filter((row) => allowed.has(row.resourceId))
      .map((row) => this.parseResource(row, docs.get(row.resourceId), canDelete))
      .sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id));
    const journal = journalRows
      .filter((row) => allowed.has(row.resourceId))
      .map((row) => this.parseJournal(row, docs.get(row.resourceId)))
      .sort((a, b) => b.at.localeCompare(a.at) || a.target.resourceId.localeCompare(b.target.resourceId))
      .slice(0, input.journalLimit ?? 50);
    return { notes, resources, entries: journal };
  }

  async readNotes(): ReturnType<IProjectMemory['readNotes']> {
    const saved = await this.primary.lookup(this.input.authority.projectId, PROJECT_MEMORY_KINDS.notes, 'notes/main');
    const { docs, allowed } = await this.readAuthorizedBatch(saved ? [{ ownership: saved, kind: 'notes' }] : []);
    if (!saved || !allowed.has(saved.resourceId)) return { notes: null };
    const held = docs.get(saved.resourceId);
    if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
    const notes = notesSchema.parse(held.payload);
    return { notes: { ...notes, rev: held.rev, target: projectMemoryTargetOf(saved), scopeId: saved.scopeId! } };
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
    const saved = await this.primary.list(this.input.authority.projectId, PROJECT_MEMORY_KINDS.resource);
    const { docs, allowed, canDelete } = await this.readAuthorizedBatch(saved.map((ownership) => ({ ownership, kind: 'resource' as const })));
    const resources = saved
      .filter((row) => allowed.has(row.resourceId))
      .map((row) => this.parseResource(row, docs.get(row.resourceId), canDelete))
      .sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id));
    return { resources };
  }

  async linkResource(given: Parameters<IProjectMemory['linkResource']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.linkResource.safeParse(given);
    if (!parsed.success) return memoryInvalidResult();
    const link: TProjectResourceLink = parsed.data.link;
    if (link.kind === 'web') {
      const url = new URL(link.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return memoryInvalidResult();
      url.hash = '';
      if (url.href.length > 2048) return memoryInvalidResult();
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
    const payload = { link: options.link, title: options.title, href: options.href, addedBy: this.actor(), addedAt: new Date().toISOString() };
    if (!resourceSchema.safeParse(payload).success) return memoryInvalidResult();
    const key = `resources/${await ProjectCataloguePolicy.hash(JSON.stringify(options.link))}`;
    return createMemoryEntry(this.services, {
      kind: 'resource',
      lookupKey: key,
      scopeId: options.scopeId,
      command: { link: options.link },
      payload: () => payload,
    });
  }

  unlinkResource(input: Parameters<IProjectMemory['unlinkResource']>[0]): Promise<TProjectMemoryResult> {
    return this.delete({ kind: 'resource', target: input.target });
  }

  async readJournal(given: Parameters<IProjectMemory['readJournal']>[0]): ReturnType<IProjectMemory['readJournal']> {
    const input = schemas.readJournal.parse(given);
    const saved = await this.primary.list(this.input.authority.projectId, PROJECT_MEMORY_KINDS.journal);
    const { docs, allowed } = await this.readAuthorizedBatch(saved.map((ownership) => ({ ownership, kind: 'journal' as const })));
    const entries = saved
      .filter((row) => allowed.has(row.resourceId))
      .map((row) => this.parseJournal(row, docs.get(row.resourceId)))
      .sort((a, b) => b.at.localeCompare(a.at) || a.target.resourceId.localeCompare(b.target.resourceId))
      .slice(0, input.limit ?? 50);
    return { entries };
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
