// The editor memory module's public action contracts. Shared project documents use Root's
// scoped metadata port; personal history and tasks use a separate session-bound self port.
import type { IManagedProjectNotes, IProjectHomeMemory, IProjectMemoryTarget, IProjectNotesEdit, IProjectResource, IProjectJournalEntry, TProjectMemoryResult } from '@mosetta/content';
import { ServerActionToken } from '@mosetta/server-action/core';

const MEMORY = 'memory';

/** how a person is called: the sign-in they came by and their login there — words to show, never compared */
export interface IPersonName {
  readonly via: string;
  readonly login: string;
}

/** a person as the host names them: their id — what they are compared by — and how they are called */
export interface IPersonRef extends IPersonName {
  readonly id: string;
}

export interface INotes {
  readonly text: string;
  /** how many times they were written — a write names the one it read */
  readonly rev: number;
  readonly at: string | null;
  /** who wrote them last: a login, or `<login> (assistant)` */
  readonly by: string | null;
}

export type TNotesWrite
  = | { readonly ok: true; readonly notes: INotes }
  | { readonly ok: false; readonly code: 'CONFLICT' | 'TOO_LONG' | 'NOT_WRITTEN'; readonly message: string; readonly notes: INotes };

export type TNotesEdited
  = | { readonly ok: true; readonly rev: number; readonly length: number; readonly max: number }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface IConversationHead {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: string;
}

/** a conversation as the workbench keeps it: what was shown, and what the model was asked */
export interface IConversationState {
  readonly items: readonly unknown[];
  readonly history: readonly unknown[];
}

export interface IKeptConversation extends IConversationHead {
  readonly state: IConversationState;
}

export type TKept
  = | { readonly ok: true; readonly conversations: readonly IConversationHead[] }
  | { readonly ok: false; readonly code: 'TOO_LARGE' | 'NOT_WRITTEN'; readonly message: string };

export type TResourceLink
  = | { readonly kind: 'github'; readonly fullName: string; readonly installationId: number }
  | { readonly kind: 'web'; readonly url: string };

/** Legacy/operator shape. Runtime project actions use IProjectResource from @mosetta/content. */
export interface IResource {
  /** its kind and what it names — one resource a repository, one an address */
  readonly id: string;
  readonly kind: TResourceLink['kind'];
  readonly link: TResourceLink;
  /** a few words for people: the repository's name, the old site's host */
  readonly title: string;
  /** where it is on the web */
  readonly href: string;
  /** who linked it, as they were called then */
  readonly addedBy: IPersonName;
  readonly addedAt: string;
  /** Legacy projection hint; Root authorizes runtime unlink by the saved-scope delete permission. */
  readonly removable: boolean;
}

export type TResourcesChange
  = | { readonly ok: true; readonly resources: readonly IResource[] }
  | { readonly ok: false; readonly code: 'BAD_LINK' | 'NOT_THEIRS' | 'NOT_FOUND'; readonly message: string };

/** what was changed on the site, in a few words — written as the changes are made */
export interface IJournalEntry {
  readonly at: string;
  /** who, as they were called then */
  readonly by: IPersonName;
  /** who did it on the person's behalf: the assistant, or the person in the editor */
  readonly source: 'assistant' | 'editor';
  /** what changed it: the tool's or the action's name */
  readonly action: string;
  readonly summary: string;
}

export const readHomeMemoryToken = new ServerActionToken<{ journalLimit?: number }, IProjectHomeMemory>({ actionName: 'readHomeMemory', serverModuleName: MEMORY, tags: ['notes', 'resources', 'journal'] });
export const readNotesToken = new ServerActionToken<{}, { notes: IManagedProjectNotes | null }>({ actionName: 'readNotes', serverModuleName: MEMORY, tags: ['notes'] });
export const createNotesToken = new ServerActionToken<{ scopeId: string; text: string }, TProjectMemoryResult>({ actionName: 'createNotes', serverModuleName: MEMORY, invalidates: ['notes'] });
export const editNotesToken = new ServerActionToken<IProjectNotesEdit, TProjectMemoryResult>({ actionName: 'toolEditNotes', serverModuleName: MEMORY, invalidates: ['notes'] });
export const writeNotesToken = new ServerActionToken<{ target: IProjectMemoryTarget | null; scopeId?: string; text: string; rev: number; byAssistant?: boolean }, TProjectMemoryResult>({ actionName: 'writeNotes', serverModuleName: MEMORY, invalidates: ['notes'] });

export const listConversationsToken = new ServerActionToken<{}, { conversations: readonly IConversationHead[] }>({ actionName: 'listConversations', serverModuleName: MEMORY });
export const readConversationToken = new ServerActionToken<{ id: string }, { conversation: IKeptConversation | null }>({ actionName: 'readConversation', serverModuleName: MEMORY });
export const keepConversationToken = new ServerActionToken<{ id: string; title: string; state: IConversationState }, TKept>({ actionName: 'keepConversation', serverModuleName: MEMORY });
export const removeConversationToken = new ServerActionToken<{ id: string }, { conversations: readonly IConversationHead[] }>({ actionName: 'removeConversation', serverModuleName: MEMORY });

export const listResourcesToken = new ServerActionToken<{}, { resources: readonly IProjectResource[] }>({ actionName: 'listResources', serverModuleName: MEMORY, tags: ['resources'] });
export const linkResourceToken = new ServerActionToken<{ scopeId: string; link: TResourceLink }, TProjectMemoryResult>({ actionName: 'linkResource', serverModuleName: MEMORY, invalidates: ['resources'] });
export const unlinkResourceToken = new ServerActionToken<{ target: IProjectMemoryTarget }, TProjectMemoryResult>({ actionName: 'unlinkResource', serverModuleName: MEMORY, invalidates: ['resources'] });
export const readJournalToken = new ServerActionToken<{ limit?: number }, { entries: readonly IProjectJournalEntry[] }>({ actionName: 'readJournal', serverModuleName: MEMORY, tags: ['journal'] });
export const addJournalToken = new ServerActionToken<{ scopeId: string; source: IJournalEntry['source']; action: string; summary: string }, TProjectMemoryResult>({ actionName: 'addJournal', serverModuleName: MEMORY, invalidates: ['journal'] });

/** a task left for the workbench's assistant, as it is handed to the person it was left for */
export interface IWaitingTask {
  /** the assistant's first message */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
}

/** the task waiting for the person who asks, taken — once; `task: null` — nothing waits for them */
export const takeTaskToken = new ServerActionToken<{}, { task: IWaitingTask | null }>({ actionName: 'takeTask', serverModuleName: MEMORY });

