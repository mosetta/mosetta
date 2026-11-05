// A PROJECT'S JOURNAL — what was changed on its site and when, written by the platform as the
// changes happen (ADR-0081). In memory for tests, over SQL for the platform
// (../migrations/0011_project_journal.sql).
import { normalizeUser } from './model';
import type { IUserRef } from './model';
import type { ISqlDatabase } from './sql';

export interface IJournalEntry {
  readonly at: string;
  readonly by: IUserRef;
  /** who did it on the person's behalf: the assistant, or the person in the editor */
  readonly source: 'assistant' | 'editor';
  /** what changed it: the tool's or the action's name */
  readonly action: string;
  /** what changed, in a few words */
  readonly summary: string;
}

export interface IProjectJournal {
  add(projectId: string, entry: IJournalEntry): Promise<void>;
  /** the newest first, at most `limit` (at most JOURNAL_READ_MAX) */
  recent(projectId: string, limit?: number): Promise<IJournalEntry[]>;
}

export const JOURNAL_READ_MAX = 100;
const SUMMARY_MAX = 300;

const bounded = (limit: number | undefined): number => Math.max(1, Math.min(JOURNAL_READ_MAX, Math.floor(limit ?? 20)));
const clipped = (entry: IJournalEntry): IJournalEntry => ({ ...entry, by: normalizeUser(entry.by), summary: entry.summary.slice(0, SUMMARY_MAX), action: entry.action.slice(0, 64) });

export class MemoryProjectJournal implements IProjectJournal {
  private readonly held = new Map<string, IJournalEntry[]>();

  add(projectId: string, entry: IJournalEntry): Promise<void> {
    this.held.set(projectId, [...(this.held.get(projectId) ?? []), clipped(entry)]);
    return Promise.resolve();
  }

  recent(projectId: string, limit?: number): Promise<IJournalEntry[]> {
    return Promise.resolve([...(this.held.get(projectId) ?? [])].sort((a, b) => b.at.localeCompare(a.at)).slice(0, bounded(limit)));
  }
}

interface IJournalRow {
  at: string;
  by_via: string;
  by_login: string;
  source: string;
  action: string;
  summary: string;
}

export class SqlProjectJournal implements IProjectJournal {
  constructor(private readonly db: ISqlDatabase) {}

  async add(projectId: string, entry: IJournalEntry): Promise<void> {
    const kept = clipped(entry);
    await this.db.prepare('INSERT INTO project_journal (project_id, at, by_via, by_login, source, action, summary) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(projectId, kept.at, kept.by.via, kept.by.login, kept.source, kept.action, kept.summary).run();
  }

  async recent(projectId: string, limit?: number): Promise<IJournalEntry[]> {
    const { results } = await this.db.prepare('SELECT at, by_via, by_login, source, action, summary FROM project_journal WHERE project_id = ? ORDER BY at DESC LIMIT ?')
      .bind(projectId, bounded(limit)).all<IJournalRow>();
    return results.map((row) => ({
      at: row.at,
      by: { via: row.by_via, login: row.by_login },
      source: row.source === 'editor' ? 'editor' : 'assistant',
      action: row.action,
      summary: row.summary,
    }));
  }
}
