import type { ISiteOfCall } from '@mosetta/server-action/core';
import { CallerFetchError } from '@mosetta/server-action/core';

export const PROJECT_MEMORY_PATH = '/__mosetta__/project-memory';
export const NOTES_MAX = 8000;
export type TProjectMemoryKind = 'notes' | 'resource' | 'journal';
export interface IProjectMemoryTarget { readonly resourceId: string; readonly incarnation: string; readonly accessVersion: number }
export interface IProjectMemoryActor { readonly via: string; readonly login: string }
export interface IProjectNotes { readonly text: string; readonly rev: number; readonly at: string | null; readonly by: string | null }
export interface IManagedProjectNotes extends IProjectNotes { readonly target: IProjectMemoryTarget; readonly scopeId: string }
export type TProjectResourceLink = { readonly kind: 'web'; readonly url: string }
  | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number };
export interface IProjectResource {
  readonly id: string; readonly target: IProjectMemoryTarget; readonly scopeId: string;
  readonly kind: TProjectResourceLink['kind']; readonly link: TProjectResourceLink;
  readonly title: string; readonly href: string; readonly addedBy: IProjectMemoryActor; readonly addedAt: string;
  /** Derived from the current saved-scope delete permission, never attribution. */
  readonly removable: boolean;
}
export interface IProjectJournalEntry {
  readonly target: IProjectMemoryTarget; readonly scopeId: string; readonly at: string; readonly by: IProjectMemoryActor;
  readonly source: 'assistant' | 'editor'; readonly action: string; readonly summary: string;
}
/** Mutation replies contain no existing text, lengths, lists, source credentials or reservation handles. */
export type TProjectMemoryResult = { readonly ok: true; readonly target: IProjectMemoryTarget; readonly rev?: number }
  | { readonly ok: false; readonly code: 'CONFLICT' | 'INVALID_INPUT'; readonly message: string };
export interface IProjectNotesEdit {
  readonly target: IProjectMemoryTarget; readonly rev?: number; readonly text?: string; readonly append?: string;
  readonly edits?: readonly { readonly old: string; readonly new: string }[];
}
export interface IProjectHomeMemory {
  readonly notes: IManagedProjectNotes | null;
  readonly resources: readonly IProjectResource[];
  readonly entries: readonly IProjectJournalEntry[];
}
export interface IProjectMemory {
  readHomeMemory(input: { readonly journalLimit?: number }): Promise<IProjectHomeMemory>;
  readNotes(): Promise<{ readonly notes: IManagedProjectNotes | null }>;
  createNotes(input: { readonly scopeId: string; readonly text: string }): Promise<TProjectMemoryResult>;
  saveNotes(input: { readonly target: IProjectMemoryTarget; readonly text: string; readonly rev: number; readonly byAssistant?: boolean }): Promise<TProjectMemoryResult>;
  editNotes(input: IProjectNotesEdit): Promise<TProjectMemoryResult>;
  listResources(): Promise<{ readonly resources: readonly IProjectResource[] }>;
  linkResource(input: { readonly scopeId: string; readonly link: TProjectResourceLink }): Promise<TProjectMemoryResult>;
  unlinkResource(input: { readonly target: IProjectMemoryTarget }): Promise<TProjectMemoryResult>;
  readJournal(input: { readonly limit?: number }): Promise<{ readonly entries: readonly IProjectJournalEntry[] }>;
  addJournal(input: { readonly scopeId: string; readonly source: 'assistant' | 'editor'; readonly action: string; readonly summary: string }): Promise<TProjectMemoryResult>;
  move(input: { readonly kind: TProjectMemoryKind; readonly target: IProjectMemoryTarget; readonly scopeId: string }): Promise<TProjectMemoryResult>;
  delete(input: { readonly kind: TProjectMemoryKind; readonly target: IProjectMemoryTarget }): Promise<TProjectMemoryResult>;
}

/** Uses only the invocation's private SITE callback. It cannot select a project or impersonate a caller. */
export class HostProjectMemory implements IProjectMemory {
  constructor(private readonly site: ISiteOfCall) {}

  private async call<T>(action: keyof IProjectMemory, input: object): Promise<T> {
    let response: Response;
    try {
      response = await this.site.fetch(PROJECT_MEMORY_PATH, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }),
      });
    } catch {
      throw new CallerFetchError(503, 'PROJECT_MEMORY_UNAVAILABLE', 'Project memory could not be reached');
    }
    if (!response.ok) {
      let code = 'PROJECT_MEMORY_UNAVAILABLE';
      try {
        const body = await response.json() as { error?: { code?: unknown } };
        if (typeof body?.error?.code === 'string') code = body.error.code;
      } catch {
        // fallback: malformed error response keeps PROJECT_MEMORY_UNAVAILABLE code
      }
      throw new CallerFetchError(response.status, code, 'The project memory request could not be completed');
    }
    return await response.json() as T;
  }

  readHomeMemory(input: Parameters<IProjectMemory['readHomeMemory']>[0]): ReturnType<IProjectMemory['readHomeMemory']> {
    return this.call('readHomeMemory', input);
  }

  readNotes(): ReturnType<IProjectMemory['readNotes']> {
    return this.call('readNotes', {});
  }

  createNotes(input: Parameters<IProjectMemory['createNotes']>[0]): ReturnType<IProjectMemory['createNotes']> {
    return this.call('createNotes', input);
  }

  saveNotes(input: Parameters<IProjectMemory['saveNotes']>[0]): ReturnType<IProjectMemory['saveNotes']> {
    return this.call('saveNotes', input);
  }

  editNotes(input: IProjectNotesEdit): ReturnType<IProjectMemory['editNotes']> {
    return this.call('editNotes', input);
  }

  listResources(): ReturnType<IProjectMemory['listResources']> {
    return this.call('listResources', {});
  }

  linkResource(input: Parameters<IProjectMemory['linkResource']>[0]): ReturnType<IProjectMemory['linkResource']> {
    return this.call('linkResource', input);
  }

  unlinkResource(input: Parameters<IProjectMemory['unlinkResource']>[0]): ReturnType<IProjectMemory['unlinkResource']> {
    return this.call('unlinkResource', input);
  }

  readJournal(input: Parameters<IProjectMemory['readJournal']>[0]): ReturnType<IProjectMemory['readJournal']> {
    return this.call('readJournal', input);
  }

  addJournal(input: Parameters<IProjectMemory['addJournal']>[0]): ReturnType<IProjectMemory['addJournal']> {
    return this.call('addJournal', input);
  }

  move(input: Parameters<IProjectMemory['move']>[0]): ReturnType<IProjectMemory['move']> {
    return this.call('move', input);
  }

  delete(input: Parameters<IProjectMemory['delete']>[0]): ReturnType<IProjectMemory['delete']> {
    return this.call('delete', input);
  }
}
