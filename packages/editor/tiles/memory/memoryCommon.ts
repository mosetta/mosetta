// A SITE'S MEMORY, as the editor's own server code keeps it (`memory.server.ts`) and the workbench,
// the assistant and any program working on the site ask it: the site's notes — what it is and for
// whom, what was decided; the conversations each person had with the assistant; what the site links
// from outside (the repository its code came from, the site it moved from); its journal — what
// was changed and when; and a task left for the assistant by whoever made the site for a person. Notes and conversations are kept in the site's content, the resources and
// the journal in its own database.
import { ServerActionToken } from '@mosetta/server-action/core';

const MEMORY = 'memory';

/** a person as the host names them */
export interface IPersonRef {
  readonly via: string;
  readonly login: string;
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

/** what the site links from outside, as anybody working on it reads it */
export interface IResource {
  /** its kind and what it names — one resource a repository, one an address */
  readonly id: string;
  readonly kind: TResourceLink['kind'];
  readonly link: TResourceLink;
  /** a few words for people: the repository's name, the old site's host */
  readonly title: string;
  /** where it is on the web */
  readonly href: string;
  /** who linked it — a repository is read through their installation of the platform's GitHub app */
  readonly addedBy: IPersonRef;
  readonly addedAt: string;
  /** the person asking may unlink it — they linked it */
  readonly removable: boolean;
}

export type TResourcesChange
  = | { readonly ok: true; readonly resources: readonly IResource[] }
  | { readonly ok: false; readonly code: 'BAD_LINK' | 'NOT_THEIRS' | 'NOT_FOUND'; readonly message: string };

/** what was changed on the site, in a few words — written as the changes are made */
export interface IJournalEntry {
  readonly at: string;
  readonly by: IPersonRef;
  /** who did it on the person's behalf: the assistant, or the person in the editor */
  readonly source: 'assistant' | 'editor';
  /** what changed it: the tool's or the action's name */
  readonly action: string;
  readonly summary: string;
}

/** a resource or a journal entry as carried in from where they were kept before (the platform's registry) */
export interface IMemoryImport {
  readonly resources: readonly { readonly link: TResourceLink; readonly title: string; readonly addedBy: IPersonRef; readonly addedAt: string }[];
  readonly journal: readonly IJournalEntry[];
}

export const readNotesToken = new ServerActionToken<{}, { notes: INotes }>({ actionName: 'readNotes', serverModuleName: MEMORY, tags: ['notes'] });
/** the notes changed by an assistant's edit (memoryLogic.ts: editedNotes) — a tool of the site */
export const editNotesToken = new ServerActionToken<{ edits?: { old: string; new: string }[]; append?: string; text?: string; rev?: number }, TNotesEdited>({ actionName: 'toolEditNotes', serverModuleName: MEMORY, invalidates: ['notes'] });
export const writeNotesToken = new ServerActionToken<{ text: string; rev: number; byAssistant?: boolean }, TNotesWrite>({ actionName: 'writeNotes', serverModuleName: MEMORY, invalidates: ['notes'] });

export const listConversationsToken = new ServerActionToken<{}, { conversations: readonly IConversationHead[] }>({ actionName: 'listConversations', serverModuleName: MEMORY });
export const readConversationToken = new ServerActionToken<{ id: string }, { conversation: IKeptConversation | null }>({ actionName: 'readConversation', serverModuleName: MEMORY });
export const keepConversationToken = new ServerActionToken<{ id: string; title: string; state: IConversationState }, TKept>({ actionName: 'keepConversation', serverModuleName: MEMORY });
export const removeConversationToken = new ServerActionToken<{ id: string }, { conversations: readonly IConversationHead[] }>({ actionName: 'removeConversation', serverModuleName: MEMORY });

export const listResourcesToken = new ServerActionToken<{}, { resources: readonly IResource[] }>({ actionName: 'listResources', serverModuleName: MEMORY, tags: ['resources'] });
export const linkResourceToken = new ServerActionToken<TResourceLink, TResourcesChange>({ actionName: 'linkResource', serverModuleName: MEMORY, invalidates: ['resources'] });
export const unlinkResourceToken = new ServerActionToken<{ id: string }, TResourcesChange>({ actionName: 'unlinkResource', serverModuleName: MEMORY, invalidates: ['resources'] });

export const readJournalToken = new ServerActionToken<{ limit?: number }, { entries: readonly IJournalEntry[] }>({ actionName: 'readJournal', serverModuleName: MEMORY, tags: ['journal'] });
export const addJournalToken = new ServerActionToken<{ source: IJournalEntry['source']; action: string; summary: string }, { ok: boolean }>({ actionName: 'addJournal', serverModuleName: MEMORY, invalidates: ['journal'] });

/** a task left for the workbench's assistant, as it is handed to the person it was left for */
export interface IWaitingTask {
  /** the assistant's first message */
  readonly task: string;
  /** the site being moved in, if there is one */
  readonly from: string | null;
}

/** the task waiting for the person who asks, taken — once; `task: null` — nothing waits for them */
export const takeTaskToken = new ServerActionToken<{}, { task: IWaitingTask | null }>({ actionName: 'takeTask', serverModuleName: MEMORY });

export const importMemoryToken = new ServerActionToken<IMemoryImport, { resources: number; journal: number }>({ actionName: 'importMemory', serverModuleName: MEMORY, invalidates: ['resources', 'journal'] });
