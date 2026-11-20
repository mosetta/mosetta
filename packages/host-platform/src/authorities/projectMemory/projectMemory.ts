import { IdentityError, ProjectCataloguePolicy } from '@mosetta/identity';
import { SqlResourceExecution, SqlResourceInitializations, SqlResourceReservations } from '@mosetta/tenancy';
import type { IResourceMutation, IResourceOwnership, ISqlDatabase } from '@mosetta/tenancy';
import { NOTES_MAX, createProjectMemorySchemas } from '@mosetta/content';
import { serverSchemaBuilder } from '@mosetta/server-action/server';
import type { IProjectMemory, IProjectMemoryActor, IProjectMemoryTarget, IProjectNotesEdit, IProjectResource, IProjectJournalEntry, TProjectMemoryKind, TProjectMemoryResult, TProjectResourceLink } from '@mosetta/content';
import { PROJECT_MEMORY_KINDS, SqlProjectMemoryPrimary, SqlProjectMemoryRepository } from '@mosetta/tenancy';
import type { IProjectMemoryStored, IProjectMemoryWrite, TProjectMemoryIoGuard } from '@mosetta/tenancy';
import { ProjectMemoryAuthority, ProjectMemoryScopeDenied } from './projectMemoryAuthority';

const { inputs: schemas, notes: notesSchema, resource: resourceSchema, journal: journalSchema } = createProjectMemorySchemas(serverSchemaBuilder);
const targetOf = ({ resourceId, incarnation, accessVersion }: IResourceOwnership): IProjectMemoryTarget => ({ resourceId, incarnation, accessVersion });
class MemoryConflict extends Error {}
const conflict = (): TProjectMemoryResult => ({ ok: false, code: 'CONFLICT', message: 'Project memory changed; reload before trying again' });
const invalid = (): TProjectMemoryResult => ({ ok: false, code: 'INVALID_INPUT', message: 'Invalid project memory input' });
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

  private readonly reservations: SqlResourceReservations;

  private readonly initializations: SqlResourceInitializations;

  private readonly execution: SqlResourceExecution;

  constructor(private readonly input: IRootProjectMemoryInput) {
    if (input.actor.id !== input.authority.personId) throw new IdentityError('FORBIDDEN');
    this.primary = new SqlProjectMemoryPrimary(input.database);
    this.reservations = new SqlResourceReservations(input.database, input.authority.mutations);
    this.initializations = new SqlResourceInitializations(input.database, input.authority.mutations);
    this.execution = new SqlResourceExecution(input.database, input.authority.mutations);
  }

  private async target(kind: TProjectMemoryKind, target: IProjectMemoryTarget): Promise<IResourceOwnership> {
    const admission = await this.input.authority.validate();
    const saved = await this.primary.read(this.input.authority.projectId, target.resourceId);
    admission.checkpoint();
    if (!saved || saved.kind !== PROJECT_MEMORY_KINDS[kind] || saved.incarnation !== target.incarnation || saved.accessVersion !== target.accessVersion
      || saved.state !== 'live' || saved.scopeId === null || saved.activeOperationId !== null) throw new MemoryConflict();
    return saved;
  }

  private async readSaved(kind: TProjectMemoryKind, saved: IResourceOwnership): Promise<IProjectMemoryStored | null> {
    const lease = await this.input.authority.read(saved, this.primary);
    lease.checkpoint();
    const result = await this.input.repository.read(saved.resourceId, saved.incarnation, kind, () => this.input.authority.read(saved, this.primary));
    lease.checkpoint();
    // A second primary confirmation closes a move/revoke/source change while INTERNAL SQL was awaited.
    await this.input.authority.read(saved, this.primary);
    lease.checkpoint();
    return result;
  }

  async readNotes(): ReturnType<IProjectMemory['readNotes']> {
    const admission = await this.input.authority.validate();
    const saved = await this.primary.lookup(this.input.authority.projectId, PROJECT_MEMORY_KINDS.notes, 'notes/main');
    admission.checkpoint();
    if (!saved) {
      this.input.authority.checkpoint(); return { notes: null };
    }
    try {
      const held = await this.readSaved('notes', saved);
      if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const notes = notesSchema.parse(held.payload);
      return { notes: { ...notes, rev: held.rev, target: targetOf(saved), scopeId: saved.scopeId! } };
    } catch (error) {
      if (error instanceof ProjectMemoryScopeDenied) return { notes: null }; throw error;
    }
  }

  async createNotes(given: Parameters<IProjectMemory['createNotes']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.createNotes.safeParse(given); if (!parsed.success) return invalid();
    return this.create('notes', 'notes/main', parsed.data.scopeId, parsed.data, () => ({ text: parsed.data.text.trim(), at: new Date().toISOString(), by: this.input.actor.login }));
  }

  async saveNotes(given: Parameters<IProjectMemory['saveNotes']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.saveNotes.safeParse(given); if (!parsed.success) return invalid();
    const value = parsed.data;
    return this.existing('notes', value.target, 'save', value, (held) => {
      if (held.rev !== value.rev) throw new MemoryConflict();
      return { text: value.text.trim(), at: new Date().toISOString(), by: value.byAssistant ? `${this.input.actor.login} (assistant)` : this.input.actor.login };
    });
  }

  async editNotes(given: IProjectNotesEdit): Promise<TProjectMemoryResult> {
    const parsed = schemas.editNotes.safeParse(given); if (!parsed.success) return invalid();
    const value = parsed.data;
    if (value.text === undefined && value.append === undefined && !value.edits || value.text !== undefined && (value.append !== undefined || value.edits || value.rev === undefined)) return invalid();
    return this.existing('notes', value.target, 'save', value, (held) => {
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
    }, undefined, (value.edits?.length ?? 0) > 0);
  }

  async listResources(): ReturnType<IProjectMemory['listResources']> {
    await this.input.authority.validate();
    const resources: IProjectResource[] = [];
    for (const saved of await this.primary.list(this.input.authority.projectId, PROJECT_MEMORY_KINDS.resource)) {
      try {
        const held = await this.readSaved('resource', saved); if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
        const value = resourceSchema.parse(held.payload);
        const removable = await this.input.authority.mayDelete(saved);
        await this.input.authority.read(saved, this.primary);
        resources.push({ ...value, id: saved.resourceId, kind: value.link.kind, target: targetOf(saved), scopeId: saved.scopeId!, removable });
      } catch (error) {
        if (!(error instanceof ProjectMemoryScopeDenied)) throw error;
      }
    }
    this.input.authority.checkpoint();
    return { resources: resources.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.id.localeCompare(b.id)) };
  }

  async linkResource(given: Parameters<IProjectMemory['linkResource']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.linkResource.safeParse(given); if (!parsed.success) return invalid();
    const link: TProjectResourceLink = parsed.data.link;
    if (link.kind === 'web') {
      const url = new URL(link.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return invalid();
      url.hash = '';
      const canonical: TProjectResourceLink = { kind: 'web', url: url.href };
      return this.link(parsed.data.scopeId, canonical, url.hostname, url.href);
    }
    // Caller supplied installation IDs are checked against actual provider ownership for this proof person.
    const lease = await this.input.authority.createScope(parsed.data.scopeId);
    const owned = await this.input.repositories(this.input.authority.personId);
    lease.checkpoint();
    const repository = owned.find((one) => one.installationId === link.installationId && one.fullName.toLowerCase() === link.fullName.toLowerCase());
    if (!repository) throw new IdentityError('FORBIDDEN');
    const canonical: TProjectResourceLink = { kind: 'github', fullName: repository.fullName, installationId: repository.installationId };
    return this.link(parsed.data.scopeId, canonical, repository.fullName, `https://github.com/${repository.fullName}`);
  }

  private async link(scopeId: string, link: TProjectResourceLink, title: string, href: string): Promise<TProjectMemoryResult> {
    const key = `resources/${await ProjectCataloguePolicy.hash(JSON.stringify(link))}`;
    return this.create('resource', key, scopeId, { link }, () => ({ link, title, href, addedBy: this.actor(), addedAt: new Date().toISOString() }));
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
        const held = await this.readSaved('journal', saved); if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
        entries.push({ ...journalSchema.parse(held.payload), target: targetOf(saved), scopeId: saved.scopeId! });
      } catch (error) {
        if (!(error instanceof ProjectMemoryScopeDenied)) throw error;
      }
    }
    // Filtering precedes ordering/limit; hidden entries reveal no count, text, time or gaps.
    this.input.authority.checkpoint();
    return { entries: entries.sort((a, b) => b.at.localeCompare(a.at) || a.target.resourceId.localeCompare(b.target.resourceId)).slice(0, input.limit ?? 50) };
  }

  async addJournal(given: Parameters<IProjectMemory['addJournal']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.addJournal.safeParse(given); if (!parsed.success) return invalid();
    return this.create('journal', `journal/${crypto.randomUUID()}`, parsed.data.scopeId, parsed.data,
      () => ({ at: new Date().toISOString(), by: this.actor(), source: parsed.data.source, action: parsed.data.action, summary: parsed.data.summary }));
  }

  async move(given: Parameters<IProjectMemory['move']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.move.safeParse(given); if (!parsed.success) return invalid();
    return this.existing(parsed.data.kind, parsed.data.target, 'move', parsed.data, (held) => held.payload, parsed.data.scopeId);
  }

  async delete(given: Parameters<IProjectMemory['delete']>[0]): Promise<TProjectMemoryResult> {
    const parsed = schemas.delete.safeParse(given); if (!parsed.success) return invalid();
    return this.existing(parsed.data.kind, parsed.data.target, 'delete', parsed.data, (held) => held.payload);
  }

  private actor(): IProjectMemoryActor {
    return { via: this.input.actor.via, login: this.input.actor.login };
  }

  private async create(kind: TProjectMemoryKind, lookupKey: string, scopeId: string, command: object, payload: () => unknown): Promise<TProjectMemoryResult> {
    const admission = await this.input.authority.createScope(scopeId);
    const held = await this.primary.lookup(this.input.authority.projectId, PROJECT_MEMORY_KINDS[kind], lookupKey);
    admission.checkpoint();
    if (held) return conflict();
    const ownership: IResourceOwnership = { projectId: this.input.authority.projectId, resourceId: crypto.randomUUID(), incarnation: crypto.randomUUID(), accessVersion: 1,
      kind: PROJECT_MEMORY_KINDS[kind], lookupKey, scopeId, state: 'live', activeOperationId: null };
    return this.mutate(kind, ownership, 'create', command, () => payload());
  }

  private async existing(kind: TProjectMemoryKind, target: IProjectMemoryTarget, action: 'save' | 'delete' | 'move', command: object,
    payload: (held: IProjectMemoryStored) => unknown, scopeId?: string, requireRead = false): Promise<TProjectMemoryResult> {
    try {
      return await this.mutate(kind, await this.target(kind, target), action, command, payload, scopeId, requireRead);
    } catch (error) {
      if (error instanceof MemoryConflict) return conflict(); throw error;
    }
  }

  private async mutate(kind: TProjectMemoryKind, saved: IResourceOwnership, action: IProjectMemoryWrite['action'], command: object,
    payload: (held: IProjectMemoryStored) => unknown, scopeId?: string, requireRead = false): Promise<TProjectMemoryResult> {
    let operation: IResourceMutation | null = null; let handle: object | null = null; let writing = false;
    const commandDigest = await ProjectCataloguePolicy.hash(JSON.stringify({ kind, action, target: targetOf(saved), command }));
    const intent = { projectId: saved.projectId, resourceId: saved.resourceId, incarnation: saved.incarnation, accessVersion: saved.accessVersion,
      operationId: crypto.randomUUID(), operation: action === 'move' ? 'move' as const : action === 'delete' ? 'delete' as const : 'save' as const,
      payloadDigest: commandDigest, recovery: { payload: JSON.stringify({ domain: 'project-memory', commandDigest, requireRead }) },
      ...(action === 'move' ? { move: { lookupKey: saved.lookupKey, scopeId: scopeId! } } : {}) };
    try {
      const reserved = action === 'create' ? await this.initializations.reserveNew({ ...saved, scopeId: saved.scopeId! }, intent) : await this.reservations.reserve(intent);
      if (!reserved.ok) return conflict();
      if (reserved.repeated) throw new IdentityError('IDENTITY_UNAVAILABLE');
      operation = reserved.mutation;
      handle = await this.execution.claim(operation.operationId, operation.nonce);
      if (!handle) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const physical = async <T>(step: string, run: (guard: TProjectMemoryIoGuard) => Promise<T>): Promise<T> => this.execution.step(handle!, step,
        await ProjectCataloguePolicy.hash(JSON.stringify({ commandDigest, step })), async (checkpoint) => {
          const guard: TProjectMemoryIoGuard = async () => {
            const lease = await this.input.authority.mutation({ intent, ownership: saved });
            checkpoint(); lease.checkpoint();
            return { deadlineMs: lease.deadlineMs, checkpoint: () => {
              lease.checkpoint(); checkpoint();
            } };
          };
          const value = await run(guard);
          checkpoint();
          return { confirmed: true, value };
        });
      const held = action === 'create' ? { rev: 0, payload: null } : await physical('internal-read', (guard) => this.input.repository.read(saved.resourceId, saved.incarnation, kind, guard));
      if (!held) throw new IdentityError('IDENTITY_UNAVAILABLE');
      const next = payload(held);
      writing = true;
      const rev = await physical('internal-write', (guard) => this.input.repository.apply({ operationId: operation!.operationId, commandDigest,
        resourceId: saved.resourceId, incarnation: saved.incarnation, kind, action, expectedRev: held.rev, payload: next }, guard));
      await this.execution.finish(handle); handle = null;
      const check = await this.input.authority.settlement({ intent, ownership: saved });
      await this.primary.complete(operation, check);
      return { ok: true, target: { ...targetOf(saved), accessVersion: saved.accessVersion + (action === 'delete' || action === 'move' ? 1 : 0) }, ...(kind === 'notes' ? { rev } : {}) };
    } catch (error) {
      if (error instanceof MemoryConflict && operation && handle && !writing) {
        await this.execution.finish(handle);
        const check = await this.input.authority.settlement({ intent, ownership: saved });
        await this.primary.cancelBeforeWrite(operation, check);
        return conflict();
      }
      if (operation) {
        try {
          await this.reservations.markUncertain(operation.operationId, operation.nonce);
        } catch { /* A lost reply retains the primary lock. */ }
      }
      throw error instanceof IdentityError ? error : new IdentityError('IDENTITY_UNAVAILABLE');
    }
  }
}
