// Site memory domain logic over JSON documents and the site's database (notes, tasks,
// conversations, linked resources, and journal).
import type { IMigration } from '@mosetta/server-action/server';
import type {
  IConversationHead,
  IConversationState,
  IJournalEntry,
  IKeptConversation,
  INotes,
  IPersonRef,
  IResource,
  IWaitingTask,
  TKept,
  TNotesWrite,
  TResourceLink,
  TResourcesChange,
} from './memoryCommon';
import {
  CONVERSATION_ID_RE,
  CONVERSATION_MAX,
  CONVERSATIONS_KEPT,
  MemoryConversations,
  MemoryNotes,
  MemoryTasks,
  NOTES_KEY,
  NOTES_MAX,
  TASK_KEY,
} from './memoryDocuments';
import type { IKeepConversationOptions, IMemoryDocuments, INotesEdit, IWriteNotesOptions } from './memoryDocuments';
import { MemoryResources } from './memoryResourceSeed';
import type { IResourceRow, IResourceSeed } from './memoryResourceSeed';

export {
  CONVERSATION_ID_RE,
  CONVERSATION_MAX,
  CONVERSATIONS_KEPT,
  MemoryConversations,
  MemoryNotes,
  MemoryResources,
  MemoryTasks,
  NOTES_KEY,
  NOTES_MAX,
  TASK_KEY,
};
export type { IKeepConversationOptions, IMemoryDocuments, INotesEdit, IWriteNotesOptions };

/** What site memory needs of the site's database — the D1-shaped client's words. */
export interface IMemoryDatabase {
  prepare(sql: string): { bind(...values: unknown[]): { all<T>(): Promise<{ results: T[] }>; run(): Promise<unknown> } };
  migrate(steps: readonly IMigration[]): Promise<unknown>;
}

/** @deprecated Use MemoryNotes.read(...) instead. */
export function readNotes(documents: IMemoryDocuments): Promise<INotes> {
  return MemoryNotes.read(documents);
}

/** @deprecated Use MemoryNotes.write(...) instead. */
export function writeNotes(
  ...[documents, text, by, rev, now = new Date()]: [documents: IMemoryDocuments, text: string, by: string, rev: number, now?: Date]
): Promise<TNotesWrite> {
  return MemoryNotes.write({ documents, text, by, rev, now });
}

/** @deprecated Use MemoryTasks.take(...) instead. */
export function takeTask(documents: IMemoryDocuments, person: IPersonRef): Promise<IWaitingTask | null> {
  return MemoryTasks.take(documents, person);
}

/** @deprecated Use MemoryNotes.edit(...) instead. */
export function editedNotes(held: INotes, asked: INotesEdit): { text: string } | { refused: string } {
  return MemoryNotes.edit(held, asked);
}

/** @deprecated Use MemoryConversations.list(...) instead. */
export function conversationsOf(documents: IMemoryDocuments, person: IPersonRef): Promise<IConversationHead[]> {
  return MemoryConversations.list(documents, person);
}

/** @deprecated Use MemoryConversations.read(...) instead. */
export function conversationOf(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IKeptConversation | null> {
  return MemoryConversations.read(documents, person, id);
}

/** @deprecated Use MemoryConversations.keep(...) instead. */
export function keepConversation(
  ...[documents, person, id, title, state, now = new Date()]: [
    documents: IMemoryDocuments,
    person: IPersonRef,
    id: string,
    title: string,
    state: IConversationState,
    now?: Date,
  ]
): Promise<TKept> {
  return MemoryConversations.keep({ documents, person, id, title, state, now });
}

/** @deprecated Use MemoryConversations.remove(...) instead. */
export function removeConversation(documents: IMemoryDocuments, person: IPersonRef, id: string): Promise<IConversationHead[]> {
  return MemoryConversations.remove(documents, person, id);
}

/** @deprecated Use MemoryResources.idOf(...) instead. */
export function resourceIdOf(link: TResourceLink): string {
  return MemoryResources.idOf(link);
}

/** @deprecated Use MemoryResources.webAddressOf(...) instead. */
export function webAddressOf(input: unknown): string | null {
  return MemoryResources.webAddressOf(input);
}

export const MEMORY_MIGRATIONS: readonly IMigration[] = [{
  name: 'mosetta-editor/0001-memory',
  sql: `CREATE TABLE IF NOT EXISTS editor_resources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  title TEXT NOT NULL,
  added_by_via TEXT NOT NULL,
  added_by_login TEXT NOT NULL,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS editor_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  by_via TEXT NOT NULL,
  by_login TEXT NOT NULL,
  source TEXT NOT NULL,
  action TEXT NOT NULL,
  summary TEXT NOT NULL,
  UNIQUE (at, by_via, by_login, action, summary)
);
CREATE INDEX IF NOT EXISTS editor_journal_at ON editor_journal (at);`,
}, {
  // who linked a resource, by their id: the one who may unlink it. NULL — linked before ids were
  // kept: nobody knows who by, and any editor unlinks it
  name: 'mosetta-editor/0002-linked-by-id',
  sql: 'ALTER TABLE editor_resources ADD COLUMN added_by_id TEXT;',
}];

/** Moving a site in leaves what it links here, for the site's own code to take in once. */
export const RESOURCES_SEED_KEY = 'resources.seed.json';

/**
 * The memory over the site's database: its schema made first — once an isolate, which serves one
 * site (a failure is tried again on the next request).
 */
export class SiteMemory {
  private static ready: Promise<unknown> | null = null;

  constructor(private readonly db: IMemoryDatabase, private readonly documents: IMemoryDocuments) {}

  /** Resets the cached migration promise so tests can swap databases cleanly. */
  static forgetSchema(): void {
    SiteMemory.ready = null;
  }

  private schema(): Promise<unknown> {
    SiteMemory.ready ??= this.db.migrate(MEMORY_MIGRATIONS).catch((e: unknown) => {
      SiteMemory.ready = null;
      throw e;
    });
    return SiteMemory.ready;
  }

  private async put(resource: { link: TResourceLink; title: string; addedBy: IPersonRef; addedAt: string }): Promise<void> {
    await this.db.prepare('INSERT INTO editor_resources (id, kind, ref, title, added_by_via, added_by_login, added_by_id, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) '
      + 'ON CONFLICT (id) DO UPDATE SET ref = excluded.ref, title = excluded.title')
      .bind(MemoryResources.idOf(resource.link), resource.link.kind, MemoryResources.refOf(resource.link), resource.title.slice(0, 200), resource.addedBy.via, resource.addedBy.login.toLowerCase(), resource.addedBy.id, resource.addedAt)
      .run();
  }

  /** Imports one-time resource seeds written into content during site move-in. */
  private async seeded(): Promise<void> {
    const seed = await this.documents.read(RESOURCES_SEED_KEY).catch(() => null);
    if (!Array.isArray(seed)) return;
    const accepted = seed.map((item: unknown) => MemoryResources.parseSeed(item));
    if (accepted.some((item) => item === null)) return;
    const rows = accepted as IResourceSeed[];
    if (new Set(rows.map((item) => MemoryResources.idOf(item.link))).size !== rows.length) return;
    for (const item of rows) await this.put(item);
    // Known-ID seeds keep the existing path. Atomic import plus conditional source consumption
    // belongs to the private Root import port; this delete is not a compare-and-swap operation.
    await this.documents.delete(RESOURCES_SEED_KEY).catch(() => undefined);
  }

  async resources(person: IPersonRef | null): Promise<IResource[]> {
    await this.schema();
    await this.seeded();
    const { results } = await this.db.prepare('SELECT * FROM editor_resources ORDER BY added_at, id').bind().all<IResourceRow>();
    return results.map((row) => MemoryResources.fromRow(row, person)).filter((r): r is IResource => r !== null);
  }

  async link(person: IPersonRef, asked: TResourceLink, now: Date = new Date()): Promise<TResourcesChange> {
    const validated = this.validateLink(asked);
    if ('error' in validated) return validated.error;
    await this.schema();
    await this.put({ link: validated.link, title: validated.title, addedBy: person, addedAt: now.toISOString() });
    return { ok: true, resources: await this.resources(person) };
  }

  async unlink(person: IPersonRef, id: string): Promise<TResourcesChange> {
    const held = (await this.resources(person)).find((r) => r.id === id);
    if (!held) return { ok: false, code: 'NOT_FOUND', message: 'nothing of the site is linked under that id' };
    if (!held.removable) return { ok: false, code: 'NOT_THEIRS', message: `${held.addedBy.login} linked it — they unlink it` };
    await this.db.prepare('DELETE FROM editor_resources WHERE id = ?').bind(id).run();
    return { ok: true, resources: await this.resources(person) };
  }

  async journal(limit = 50): Promise<IJournalEntry[]> {
    await this.schema();
    const { results } = await this.db.prepare('SELECT at, by_via, by_login, source, action, summary FROM editor_journal ORDER BY at DESC, id DESC LIMIT ?')
      .bind(Math.min(Math.max(1, Math.floor(limit)), 200))
      .all<{ at: string; by_via: string; by_login: string; source: string; action: string; summary: string }>();
    return results.map((r) => ({ at: r.at, by: { via: r.by_via, login: r.by_login }, source: r.source === 'editor' ? 'editor' : 'assistant', action: r.action, summary: r.summary }));
  }

  async write(entry: IJournalEntry): Promise<void> {
    await this.schema();
    await this.db.prepare('INSERT OR IGNORE INTO editor_journal (at, by_via, by_login, source, action, summary) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(entry.at, entry.by.via, entry.by.login.toLowerCase(), entry.source, entry.action.slice(0, 80), entry.summary.slice(0, 500))
      .run();
  }

  private validateLink(asked: TResourceLink): { link: TResourceLink; title: string } | { error: TResourcesChange } {
    if (asked.kind === 'web') {
      const url = MemoryResources.webAddressOf(asked.url);
      if (!url) return { error: { ok: false, code: 'BAD_LINK', message: 'url: a site\'s address' } };
      return { link: { kind: 'web', url }, title: new URL(url).host };
    }
    const fullName = typeof asked.fullName === 'string' ? asked.fullName.trim() : '';
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName) || !Number.isSafeInteger(asked.installationId)) {
      return { error: { ok: false, code: 'BAD_LINK', message: 'a repository: its "owner/name" and the installation that reads it' } };
    }
    return { link: { kind: 'github', fullName, installationId: asked.installationId }, title: fullName };
  }
}
